import { exec, one } from "./db";
import { hashToken, newToken, tokenPrefix } from "./auth";

/**
 * 토큰 발급·재발급·폐기.
 * 평문은 발급한 그 순간의 응답에만 실리고, DB 에는 SHA-256 해시와 접두사만 남는다.
 */

export type IssuedToken = {
  token: string;
  token_prefix: string;
  token_expires_at: string | null;
};

function expiryFromDays(days: number | null): string | null {
  if (days === null) return null;
  const d = new Date(Date.now() + days * 86_400_000);
  return d.toISOString();
}

export async function issueToken(agentId: string, expiresInDays: number | null): Promise<IssuedToken> {
  const token = newToken();
  const hash = hashToken(token);
  const prefix = tokenPrefix(token);
  const expiresAt = expiryFromDays(expiresInDays);

  await exec(
    `INSERT INTO hub_agent_tokens (agent_id, token_hash, token_prefix, expires_at)
     VALUES ($1, $2, $3, $4::timestamptz)`,
    [agentId, hash, prefix, expiresAt],
  );
  await exec(
    `UPDATE hub_agents
        SET token_hash = $2, token_prefix = $3, token_expires_at = $4::timestamptz,
            token_revoked = false, updated_at = now()
      WHERE id = $1`,
    [agentId, hash, prefix, expiresAt],
  );

  return { token, token_prefix: prefix, token_expires_at: expiresAt };
}

export async function revokeToken(agentId: string): Promise<boolean> {
  const row = await one<{ token_hash: string | null }>(
    "SELECT token_hash FROM hub_agents WHERE id = $1",
    [agentId],
  );
  if (!row) return false;
  if (row.token_hash) {
    await exec(
      "UPDATE hub_agent_tokens SET revoked_at = now() WHERE token_hash = $1 AND revoked_at IS NULL",
      [row.token_hash],
    );
  }
  await exec(
    `UPDATE hub_agents
        SET token_hash = NULL, token_prefix = NULL, token_expires_at = NULL,
            token_revoked = true, updated_at = now()
      WHERE id = $1`,
    [agentId],
  );
  return true;
}

export async function tokenStatus(agentId: string) {
  return one<{
    token_prefix: string | null;
    token_expires_at: string | null;
    token_revoked: boolean;
    last_seen_at: string | null;
  }>(
    `SELECT token_prefix, token_expires_at, token_revoked, last_seen_at
       FROM hub_agents WHERE id = $1`,
    [agentId],
  );
}
