const MANAGED_WORKER_ACP_EXTENSION_PATH = /^\/opt\/(?:[^/]+\/)*extensions\/acp-agent\/index\.(?:ts|js)$/;

export function hasAttestedManagedWorkerAcpExtension(extensionPaths: readonly unknown[]): boolean {
  return extensionPaths.some((value) => typeof value === "string" && MANAGED_WORKER_ACP_EXTENSION_PATH.test(value));
}
