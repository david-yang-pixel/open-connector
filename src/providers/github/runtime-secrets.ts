import type { ProviderActionHandlerSubset } from "../provider-executors.ts";
import type { GitHubActionHandler } from "./runtime-shared.ts";

import { cryptoBoxSeal, crypto_box_PUBLICKEYBYTES } from "@serenity-kit/noble-sodium";
import { Buffer } from "node:buffer";
import { base64Bytes, optionalInteger, optionalString, requiredArray, requiredRawString } from "../../core/cast.ts";
import { encodePathSegment, hasPathTraversalSegment } from "../../core/request.ts";
import {
  providerInputError,
  providerResponseError,
  requiredInputString,
  requiredResponseRecord,
  runProviderRequest,
} from "../provider-runtime.ts";
import { githubRequestJson, githubRequestNoContent } from "./runtime-shared.ts";
import { repositorySecretMaxBytes, repositorySecretNamePattern } from "./secret-constraints.ts";

const secretNamePattern = new RegExp(repositorySecretNamePattern, "u");

export const repositorySecretActionHandlers: ProviderActionHandlerSubset<"github", GitHubActionHandler> = {
  list_repository_secrets(input, { accessToken, fetcher, signal }) {
    const path = repositorySecretsPath(input);
    return runProviderRequest({ label: "GitHub", signal }, async (signal) => {
      const response = await githubRequestJson<unknown>({
        accessToken,
        fetcher,
        signal,
        path,
        query: { per_page: optionalInteger(input.perPage), page: optionalInteger(input.page) },
      });
      const payload = requiredResponseRecord(response, "GitHub repository secrets response");
      const totalCount = optionalInteger(payload.total_count);
      if (totalCount === undefined || totalCount < 0) {
        throw providerResponseError("GitHub repository secrets total_count must be a non-negative integer.");
      }
      const secrets = requiredArray(payload.secrets, "GitHub repository secrets", providerResponseError).map((item) => {
        const secret = requiredResponseRecord(item, "GitHub repository secret");
        return {
          name: requiredRawString(secret.name, "GitHub repository secret name", providerResponseError),
          created_at: requiredRawString(
            secret.created_at,
            "GitHub repository secret created_at",
            providerResponseError,
          ),
          updated_at: requiredRawString(
            secret.updated_at,
            "GitHub repository secret updated_at",
            providerResponseError,
          ),
        };
      });
      return { total_count: totalCount, secrets };
    });
  },

  delete_repository_secret(input, { accessToken, fetcher, signal }) {
    const path = `${repositorySecretsPath(input)}/${readSecretName(input.secretName)}`;
    return runProviderRequest({ label: "GitHub", signal }, async (signal) => {
      await githubRequestNoContent({ accessToken, fetcher, signal, method: "DELETE", path });
      return { ok: true };
    });
  },

  create_or_update_repository_secret(input, { accessToken, fetcher, signal }) {
    const secretsPath = repositorySecretsPath(input);
    const secretName = readSecretName(input.secretName);
    const secretValue = requiredRawString(input.secretValue, "secretValue", providerInputError);
    if (Buffer.byteLength(secretValue, "utf8") > repositorySecretMaxBytes) {
      throw providerInputError("secretValue must be at most 48 KiB in UTF-8.");
    }

    return runProviderRequest({ label: "GitHub", signal }, async (signal) => {
      const response = await githubRequestJson<unknown>({
        accessToken,
        fetcher,
        signal,
        path: `${secretsPath}/public-key`,
      });
      const key = requiredResponseRecord(response, "GitHub repository secret public key response");
      const keyId = optionalString(key.key_id);
      if (!keyId) {
        throw providerResponseError("GitHub did not return a repository secret public key ID.");
      }
      const publicKey = base64Bytes(key.key, "GitHub repository secret public key", providerResponseError);
      if (publicKey.byteLength !== crypto_box_PUBLICKEYBYTES) {
        throw providerResponseError("GitHub returned an invalid repository secret public key.");
      }

      await githubRequestNoContent({
        accessToken,
        fetcher,
        signal,
        method: "PUT",
        path: `${secretsPath}/${secretName}`,
        body: { encrypted_value: encryptRepositorySecret(secretValue, publicKey), key_id: keyId },
      });
      return { ok: true };
    });
  },
};

function repositorySecretsPath(input: Record<string, unknown>): string {
  const owner = encodePathSegment(requiredInputString(input.owner, "owner"));
  const repo = encodePathSegment(requiredInputString(input.repo, "repo"));
  const path = `/repos/${owner}/${repo}/actions/secrets`;
  if (hasPathTraversalSegment(path)) {
    throw providerInputError("GitHub repository secret paths cannot contain dot segments.");
  }
  return path;
}

function readSecretName(value: unknown): string {
  const name = requiredRawString(value, "secretName", providerInputError);
  if (!secretNamePattern.test(name)) {
    throw providerInputError(
      "secretName must start with a letter or underscore and contain only letters, digits, or underscores. The GITHUB_ prefix is reserved.",
    );
  }
  return name;
}

function encryptRepositorySecret(secretValue: string, publicKey: Uint8Array): string {
  try {
    const sealed = cryptoBoxSeal({ message: new TextEncoder().encode(secretValue), publicKey });
    return Buffer.from(sealed).toString("base64");
  } catch {
    throw providerResponseError("Could not encrypt the repository secret with GitHub's public key.");
  }
}
