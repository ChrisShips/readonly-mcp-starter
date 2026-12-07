/**
 * Who is calling. It's built only from a verified credential: an MCP API key
 * over HTTP, or the process config over stdio. Tools never take a tenant or a
 * role as input, so the model can't ask for someone else's data.
 */
export interface Principal {
  /** Tenant the caller belongs to. Every upstream call and every returned record is scoped to it. */
  readonly tenantId: string;
  /** Role name, such as "viewer" or "editor". It decides which tools the caller can see and call. */
  readonly role: string;
  /** Id of the credential, never the secret itself. It shows up in audit logs and binds confirmations. */
  readonly keyId: string;
}
