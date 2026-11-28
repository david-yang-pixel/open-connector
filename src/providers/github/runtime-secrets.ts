import type { ProviderActionHandlerSubset } from "../provider-executors.ts";
import type { GitHubActionHandler } from "./runtime-shared.ts";

import { cryptoBoxSeal, crypto_box_PUBLICKEYBYTES } from "@serenity-kit/noble-sodium";
import { Buffer } from "node:buffer";
import { optionalInteger, optionalRawString, optionalString, requiredRawString } from "../../core/cast.ts";
import { encodePathSegment, hasPathTraversalSegment } from "../../core/request.ts";
import { providerInputError, providerResponseError, requiredInputString } from "../provider-runtime.ts";
import { githubRequestJson, githubRequestNoContent } from "./runtime-shared.ts";

interface GitHubRepositorySecrets {
  total_count: number;
  secrets: { name: string; created_at: string; updated_at: string }[];
}

export const repositorySecretActionHandlers: ProviderActionHandlerSubset<"github", GitHubActionHandler> = {
  async list_repository_secrets(input, context) {
    const { total_count, secrets } = await githubRequestJson<GitHubRepositorySecrets>({
      ...context,
      path: repositorySecretsPath(input),
      query: { per_page: optionalInteger(input.perPage), page: optionalInteger(input.page) },
    });
    return {
      total_count,
      secrets: secrets.map(({ name, created_at, updated_at }) => ({ name, created_at, updated_at })),
    };
  },

  async delete_repository_secret(input, context) {
    await githubRequestNoContent({
      ...context,
      method: "DELETE",
      path: repositorySecretsPath(input, requiredInputString(input.secretName, "secretName")),
    });
    return { ok: true };
  },

  async create_or_update_repository_secret(input, context) {
    const path = repositorySecretsPath(input, requiredInputString(input.secretName, "secretName"));
    const secretValue = requiredRawString(input.secretValue, "secretValue", providerInputError);
    const publicKey = await githubRequestJson<Record<string, unknown> | null>({
      ...context,
      path: repositorySecretsPath(input, "public-key"),
    });
    const keyId = optionalString(publicKey?.key_id);
    const key = optionalRawString(publicKey?.key);
    if (!keyId || !key) {
      throw providerResponseError("GitHub did not return a repository secret public key and key ID.");
    }
    const encryptedValue = encryptRepositorySecret(secretValue, key);

    await githubRequestNoContent({
      ...context,
      method: "PUT",
      path,
      body: { encrypted_value: encryptedValue, key_id: keyId },
    });
    return { ok: true };
  },
};

function repositorySecretsPath(input: Record<string, unknown>, suffix?: string): string {
  const owner = encodePathSegment(requiredInputString(input.owner, "owner"));
  const repo = encodePathSegment(requiredInputString(input.repo, "repo"));
  const path = `/repos/${owner}/${repo}/actions/secrets${suffix === undefined ? "" : `/${encodePathSegment(suffix)}`}`;
  if (hasPathTraversalSegment(path)) {
    throw providerInputError("GitHub repository secret paths cannot contain dot segments.");
  }
  return path;
}

function encryptRepositorySecret(secretValue: string, key: string): string {
  const publicKey = Buffer.from(key, "base64");
  if (publicKey.length !== crypto_box_PUBLICKEYBYTES || publicKey.toString("base64") !== key) {
    throw providerResponseError("GitHub returned an invalid repository secret public key.");
  }
  try {
    const sealed = cryptoBoxSeal({ message: new TextEncoder().encode(secretValue), publicKey });
    return Buffer.from(sealed).toString("base64");
  } catch {
    throw providerResponseError("Could not encrypt the repository secret with GitHub's public key.");
  }
}
