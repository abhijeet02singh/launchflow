import {
  ProviderError,
  type WebProvider
} from "@launchflow/core";
import type { WebDeploymentProvider } from "./types.js";

/**
 * Registry for discovering and dispatching WebDeploymentProvider adapters.
 */
export class WebProviderRegistry {
  private readonly providers = new Map<WebProvider, WebDeploymentProvider>();

  /**
   * Registers a provider adapter.
   */
  public register(provider: WebDeploymentProvider): void {
    this.providers.set(provider.provider, provider);
  }

  /**
   * Retrieves a registered provider adapter, or undefined if not registered.
   */
  public get(provider: WebProvider): WebDeploymentProvider | undefined {
    return this.providers.get(provider);
  }

  /**
   * Resolves a registered provider adapter, throwing ProviderError if not found.
   */
  public resolve(provider: WebProvider): WebDeploymentProvider {
    const adapter = this.providers.get(provider);
    if (!adapter) {
      throw new ProviderError(
        "PROVIDER_NOT_REGISTERED",
        `Web deployment provider '${provider}' is not registered or supported in this runtime.`,
        { provider },
        `Ensure an adapter for '${provider}' is registered in WebProviderRegistry.`
      );
    }
    return adapter;
  }

  /**
   * Checks whether a provider adapter is registered.
   */
  public has(provider: WebProvider): boolean {
    return this.providers.has(provider);
  }

  /**
   * Returns a list of all registered provider names.
   */
  public listSupported(): readonly WebProvider[] {
    return Array.from(this.providers.keys()).sort();
  }

  /**
   * Clears all registered providers (primarily for test isolation).
   */
  public clear(): void {
    this.providers.clear();
  }
}

/**
 * Global default registry instance.
 */
const defaultRegistry = new WebProviderRegistry();

export function getDefaultProviderRegistry(): WebProviderRegistry {
  return defaultRegistry;
}

export function registerDefaultWebProvider(provider: WebDeploymentProvider): void {
  defaultRegistry.register(provider);
}

export function resolveWebProvider(provider: WebProvider): WebDeploymentProvider {
  return defaultRegistry.resolve(provider);
}

export function hasWebProvider(provider: WebProvider): boolean {
  return defaultRegistry.has(provider);
}

