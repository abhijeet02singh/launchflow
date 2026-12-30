import {
  LaunchFlowError,
  type SanitizedHostingEnvVarMetadata
} from "@launchflow/core";
import { redactSecrets } from "@launchflow/logger";
import type {
  RailwayCreateProjectInput,
  RailwayCreateServiceInput,
  RailwayDeleteVariableInput,
  RailwayEnvironment,
  RailwayProject,
  RailwayProjectWithDetails,
  RailwayService,
  RailwaySetupClientInterface,
  RailwayTeam,
  RailwayUpdateServiceInstanceInput,
  RailwayUpsertVariableInput,
  RailwayUser
} from "./types.js";

export interface RailwayGraphQLClientOptions {
  readonly token: string;
  readonly baseUrl?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly fetchFn?: typeof fetch | undefined;
}

export class RailwayGraphQLClient implements RailwaySetupClientInterface {
  private readonly _token: string;
  private readonly _baseUrl: string;
  private readonly _timeoutMs: number;
  private readonly _fetch: typeof fetch;

  constructor(options: RailwayGraphQLClientOptions) {
    if (!options.token || options.token.trim().length === 0) {
      throw new LaunchFlowError(
        "Railway token is required but was empty or missing.",
        "RAILWAY_TOKEN_MISSING",
        "Set RAILWAY_TOKEN or RAILWAY_API_TOKEN in your environment or credential broker."
      );
    }

    this._token = options.token.trim();
    this._baseUrl = (options.baseUrl ?? "https://backboard.railway.com/graphql/v2").replace(/\/+$/, "");
    this._timeoutMs = options.timeoutMs ?? 15000;
    this._fetch = options.fetchFn ?? globalThis.fetch;
  }

  public get token(): string {
    return this._token;
  }

  public get baseUrl(): string {
    return this._baseUrl;
  }

  /**
   * Internal GraphQL execution helper.
   * Enforces bounded retries for queries and strictly ZERO retries for mutations.
   */
  private async _executeGraphQL<T>(
    query: string,
    variables: Record<string, unknown> = {},
    isMutation = false
  ): Promise<T> {
    const maxRetries = isMutation ? 0 : 2; // Total attempts = 1 for mutation, up to 3 for query
    let attempt = 0;

    while (true) {
      attempt++;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this._timeoutMs);

      try {
        const response = await this._fetch(this._baseUrl, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${this._token}`,
            "Content-Type": "application/json",
            Accept: "application/json"
          },
          body: JSON.stringify({ query, variables }),
          signal: controller.signal
        });

        clearTimeout(timer);

        if (!response.ok) {
          const status = response.status;
          let errorBody = "";
          try {
            errorBody = await response.text();
          } catch {
            // Ignore text read error
          }

          // If rate limited (HTTP 429) on a query, check for retry
          if (status === 429 && !isMutation && attempt <= maxRetries) {
            const backoff = Math.min(1000 * Math.pow(2, attempt) + Math.random() * 200, 5000);
            await new Promise((resolve) => setTimeout(resolve, backoff));
            continue;
          }

          const redacted = redactSecrets(errorBody);
          throw new LaunchFlowError(
            `Railway API HTTP error ${status}: ${redacted.substring(0, 300)}`,
            status === 401 || status === 403 ? "RAILWAY_AUTH_FAILED" : "RAILWAY_API_ERROR"
          );
        }

        const json = (await response.json()) as {
          readonly data?: T;
          readonly errors?: readonly { readonly message: string }[];
        };

        if (json.errors && json.errors.length > 0) {
          const errorMsg = json.errors.map((e) => e.message).join("; ");
          const redacted = redactSecrets(errorMsg);
          throw new LaunchFlowError(
            `Railway GraphQL error: ${redacted}`,
            "RAILWAY_GRAPHQL_ERROR"
          );
        }

        if (!json.data) {
          throw new LaunchFlowError(
            "Railway GraphQL response missing data payload.",
            "RAILWAY_EMPTY_RESPONSE"
          );
        }

        return json.data;
      } catch (err: unknown) {
        clearTimeout(timer);

        if (err instanceof LaunchFlowError) {
          // Do not retry 401/403 auth errors
          if (err.code === "RAILWAY_AUTH_FAILED" || isMutation || attempt > maxRetries) {
            throw err;
          }
        }

        const isAbort = (err as Error)?.name === "AbortError";
        const isNetworkTransient =
          isAbort ||
          (err as Error)?.message?.includes("fetch failed") ||
          (err as Error)?.message?.includes("ECONNRESET") ||
          (err as Error)?.message?.includes("ETIMEDOUT");

        if (isNetworkTransient && !isMutation && attempt <= maxRetries) {
          const backoff = 500 * Math.pow(2, attempt) + Math.random() * 200;
          await new Promise((resolve) => setTimeout(resolve, backoff));
          continue;
        }

        if (isAbort) {
          throw new LaunchFlowError(
            `Railway GraphQL request timed out after ${this._timeoutMs}ms.`,
            "RAILWAY_TIMEOUT"
          );
        }

        throw new LaunchFlowError(
          `Railway GraphQL network failure: ${(err as Error)?.message ?? String(err)}`,
          "RAILWAY_NETWORK_ERROR"
        );
      }
    }
  }

  // ==========================================================================
  // Public Client Operations
  // ==========================================================================

  public async getMe(): Promise<{ readonly user: RailwayUser; readonly teams: readonly RailwayTeam[] }> {
    const query = `
      query me {
        me {
          id
          name
          email
          teams {
            edges {
              node {
                id
                name
              }
            }
          }
        }
      }
    `;

    interface MeResponse {
      readonly me: {
        readonly id: string;
        readonly name: string | null;
        readonly email: string;
        readonly teams?: {
          readonly edges?: readonly {
            readonly node: {
              readonly id: string;
              readonly name: string;
            };
          }[];
        };
      };
    }

    const data = await this._executeGraphQL<MeResponse>(query, {}, false);
    const user: RailwayUser = {
      id: data.me.id,
      name: data.me.name,
      email: data.me.email
    };
    const teams: RailwayTeam[] = (data.me.teams?.edges ?? []).map((e) => ({
      id: e.node.id,
      name: e.node.name
    }));

    return { user, teams };
  }

  public async listProjects(): Promise<readonly RailwayProjectWithDetails[]> {
    const query = `
      query projects {
        projects {
          edges {
            node {
              id
              name
              description
              createdAt
              updatedAt
              services {
                edges {
                  node {
                    id
                    name
                    icon
                  }
                }
              }
              environments {
                edges {
                  node {
                    id
                    name
                    isEphemeral
                  }
                }
              }
            }
          }
        }
      }
    `;

    interface ProjectsResponse {
      readonly projects: {
        readonly edges?: readonly {
          readonly node: {
            readonly id: string;
            readonly name: string;
            readonly description?: string | null;
            readonly createdAt?: string;
            readonly updatedAt?: string;
            readonly services?: {
              readonly edges?: readonly {
                readonly node: {
                  readonly id: string;
                  readonly name: string;
                  readonly icon?: string | null;
                };
              }[];
            };
            readonly environments?: {
              readonly edges?: readonly {
                readonly node: {
                  readonly id: string;
                  readonly name: string;
                  readonly isEphemeral?: boolean;
                };
              }[];
            };
          };
        }[];
      };
    }

    const data = await this._executeGraphQL<ProjectsResponse>(query, {}, false);
    const projects: RailwayProjectWithDetails[] = (data.projects.edges ?? []).map((e) => {
      const p = e.node;
      const services: RailwayService[] = (p.services?.edges ?? []).map((s) => ({
        id: s.node.id,
        name: s.node.name,
        icon: s.node.icon
      }));
      const environments: RailwayEnvironment[] = (p.environments?.edges ?? []).map((env) => ({
        id: env.node.id,
        name: env.node.name,
        isEphemeral: env.node.isEphemeral
      }));

      return {
        id: p.id,
        name: p.name,
        description: p.description,
        createdAt: p.createdAt,
        updatedAt: p.updatedAt,
        services,
        environments
      };
    });

    return projects;
  }

  public async getProject(projectId: string): Promise<RailwayProjectWithDetails | null> {
    const query = `
      query project($id: String!) {
        project(id: $id) {
          id
          name
          description
          createdAt
          updatedAt
          services {
            edges {
              node {
                id
                name
                icon
              }
            }
          }
          environments {
            edges {
              node {
                id
                name
                isEphemeral
              }
            }
          }
        }
      }
    `;

    interface SingleProjectResponse {
      readonly project?: {
        readonly id: string;
        readonly name: string;
        readonly description?: string | null;
        readonly createdAt?: string;
        readonly updatedAt?: string;
        readonly services?: {
          readonly edges?: readonly {
            readonly node: {
              readonly id: string;
              readonly name: string;
              readonly icon?: string | null;
            };
          }[];
        };
        readonly environments?: {
          readonly edges?: readonly {
            readonly node: {
              readonly id: string;
              readonly name: string;
              readonly isEphemeral?: boolean;
            };
          }[];
        };
      } | null;
    }

    try {
      const data = await this._executeGraphQL<SingleProjectResponse>(query, { id: projectId }, false);
      if (!data.project) return null;

      const p = data.project;
      const services: RailwayService[] = (p.services?.edges ?? []).map((s) => ({
        id: s.node.id,
        name: s.node.name,
        icon: s.node.icon
      }));
      const environments: RailwayEnvironment[] = (p.environments?.edges ?? []).map((env) => ({
        id: env.node.id,
        name: env.node.name,
        isEphemeral: env.node.isEphemeral
      }));

      return {
        id: p.id,
        name: p.name,
        description: p.description,
        createdAt: p.createdAt,
        updatedAt: p.updatedAt,
        services,
        environments
      };
    } catch (err: unknown) {
      if (err instanceof LaunchFlowError && err.code === "RAILWAY_GRAPHQL_ERROR" && err.message.includes("not found")) {
        return null;
      }
      throw err;
    }
  }

  public async createProject(input: RailwayCreateProjectInput): Promise<RailwayProject> {
    const mutation = `
      mutation projectCreate($input: ProjectCreateInput!) {
        projectCreate(input: $input) {
          id
          name
          description
          createdAt
        }
      }
    `;

    interface ProjectCreateResponse {
      readonly projectCreate: {
        readonly id: string;
        readonly name: string;
        readonly description?: string | null;
        readonly createdAt?: string;
      };
    }

    const data = await this._executeGraphQL<ProjectCreateResponse>(
      mutation,
      { input: { name: input.name, description: input.description, teamId: input.teamId } },
      true
    );

    return data.projectCreate;
  }

  public async createService(input: RailwayCreateServiceInput): Promise<RailwayService> {
    const mutation = `
      mutation serviceCreate($input: ServiceCreateInput!) {
        serviceCreate(input: $input) {
          id
          name
          icon
        }
      }
    `;

    interface ServiceCreateResponse {
      readonly serviceCreate: {
        readonly id: string;
        readonly name: string;
        readonly icon?: string | null;
      };
    }

    const data = await this._executeGraphQL<ServiceCreateResponse>(
      mutation,
      { input: { projectId: input.projectId, name: input.name, source: input.source } },
      true
    );

    return data.serviceCreate;
  }

  public async updateServiceInstance(
    serviceId: string,
    environmentId: string,
    input: RailwayUpdateServiceInstanceInput
  ): Promise<boolean> {
    const mutation = `
      mutation serviceInstanceUpdate($serviceId: String!, $environmentId: String!, $input: ServiceInstanceUpdateInput!) {
        serviceInstanceUpdate(serviceId: $serviceId, environmentId: $environmentId, input: $input)
      }
    `;

    interface ServiceInstanceUpdateResponse {
      readonly serviceInstanceUpdate: boolean;
    }

    const data = await this._executeGraphQL<ServiceInstanceUpdateResponse>(
      mutation,
      {
        serviceId,
        environmentId,
        input: {
          buildCommand: input.buildCommand,
          startCommand: input.startCommand,
          rootDirectory: input.rootDirectory,
          healthcheckPath: input.healthcheckPath
        }
      },
      true
    );

    return data.serviceInstanceUpdate === true;
  }

  public async listVariables(
    projectId: string,
    environmentId: string,
    serviceId?: string
  ): Promise<readonly SanitizedHostingEnvVarMetadata[]> {
    const query = `
      query variables($projectId: String!, $environmentId: String!, $serviceId: String) {
        variables(projectId: $projectId, environmentId: $environmentId, serviceId: $serviceId)
      }
    `;

    interface VariablesResponse {
      readonly variables: Record<string, string>;
    }

    const data = await this._executeGraphQL<VariablesResponse>(
      query,
      { projectId, environmentId, serviceId },
      false
    );

    const rawMap = data.variables ?? {};
    const result: SanitizedHostingEnvVarMetadata[] = [];

    // Redact secret values: only expose variable names and metadata
    for (const key of Object.keys(rawMap)) {
      result.push({
        id: `railway:${projectId}:${environmentId}:${serviceId ?? "shared"}:${key}`,
        key,
        targets: ["production"], // Mapped to the target environment
        type: "secret"
      });
    }

    return result.sort((a, b) => a.key.localeCompare(b.key));
  }

  public async upsertVariable(input: RailwayUpsertVariableInput): Promise<boolean> {
    const mutation = `
      mutation variableUpsert($input: VariableUpsertInput!) {
        variableUpsert(input: $input)
      }
    `;

    interface VariableUpsertResponse {
      readonly variableUpsert: boolean;
    }

    const data = await this._executeGraphQL<VariableUpsertResponse>(
      mutation,
      {
        input: {
          projectId: input.projectId,
          environmentId: input.environmentId,
          serviceId: input.serviceId,
          name: input.name,
          value: input.value
        }
      },
      true
    );

    return data.variableUpsert === true;
  }

  public async deleteVariable(input: RailwayDeleteVariableInput): Promise<boolean> {
    const mutation = `
      mutation variableDelete($input: VariableDeleteInput!) {
        variableDelete(input: $input)
      }
    `;

    interface VariableDeleteResponse {
      readonly variableDelete: boolean;
    }

    const data = await this._executeGraphQL<VariableDeleteResponse>(
      mutation,
      {
        input: {
          projectId: input.projectId,
          environmentId: input.environmentId,
          serviceId: input.serviceId,
          name: input.name
        }
      },
      true
    );

    return data.variableDelete === true;
  }
}
