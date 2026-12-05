import { ApiError } from "app/common/ApiError";
import { AssistantProvider } from "app/common/Assistant";
import { AiAssistantConfig } from "app/common/Config";
import { parseUrlId } from "app/common/gristUrls";
import { tryParseUrl } from "app/common/gutil";
import { NEW_DOCUMENT_CODE } from "app/common/UserAPI";
import { Document } from "app/gen-server/entity/Document";
import { HomeDBManager } from "app/gen-server/lib/homedb/HomeDBManager";
import { appSettings } from "app/server/lib/AppSettings";
import { OptDocSession } from "app/server/lib/DocSession";
import {
  AssistantV1Options,
  AssistantV2Options,
} from "app/server/lib/IAssistant";
import log from "app/server/lib/log";
import { getLogMeta } from "app/server/lib/sessionUtils";

import { createHash } from "crypto";

export function getAssistantV1Options(): AssistantV1Options {
  const apiKey = appSettings
    .section("assistant")
    .flag("apiKey")
    .readString({
      envVar: ["ASSISTANT_API_KEY", "OPENAI_API_KEY"],
      preferredEnvVar: "ASSISTANT_API_KEY",
      censor: true,
    });
  const completionEndpoint = appSettings
    .section("assistant")
    .flag("chatCompletionEndpoint")
    .readString({
      envVar: "ASSISTANT_CHAT_COMPLETION_ENDPOINT",
    });
  const model = appSettings.section("assistant").flag("model").readString({
    envVar: "ASSISTANT_MODEL",
  });
  const longerContextModel = appSettings
    .section("assistant")
    .flag("longerContextModel")
    .readString({
      envVar: "ASSISTANT_LONGER_CONTEXT_MODEL",
    });
  const maxTokens = appSettings.section("assistant").flag("maxTokens").readInt({
    envVar: "ASSISTANT_MAX_TOKENS",
    minValue: 1,
  });
  return {
    apiKey,
    completionEndpoint,
    model,
    longerContextModel,
    maxTokens,
  };
}

export function getAssistantV2Options(): AssistantV2Options {
  const maxToolCalls = appSettings
    .section("assistant")
    .flag("maxToolCalls")
    .readInt({
      envVar: "ASSISTANT_MAX_TOOL_CALLS",
      minValue: 0,
    });
  const structuredOutput = appSettings
    .section("assistant")
    .flag("structuredOutput")
    .readBool({
      envVar: "ASSISTANT_STRUCTURED_OUTPUT",
      defaultValue: false,
    });
  const streaming = appSettings
    .section("assistant")
    .flag("streaming")
    .readBool({
      envVar: "ASSISTANT_STREAMING",
    });
  return {
    ...getAssistantV1Options(),
    maxToolCalls,
    structuredOutput,
    streaming,
  };
}

/**
 * Reads the assistant settings of the site that governs a request, given that site as a domain
 * or an id. Returns `null` when no site setting applies, and the install's own configuration
 * stands unchanged.
 *
 * Pass the acting `userId` wherever one is known: a personal site is addressed as the merged
 * org, which stands for every personal site at once, so the user is the only thing that picks
 * out which one is meant.
 */
export async function getAssistantOrgConfig(
  dbManager: HomeDBManager,
  org: string | number | null | undefined,
  userId?: number | null,
): Promise<AiAssistantConfig | null> {
  if (org === null || org === undefined || org === "") { return null; }
  if (dbManager.isMergedOrg(org)) {
    // Anonymous users own no site, so the merged org resolves to nothing for them.
    if (!userId || userId === dbManager.getAnonymousUserId()) {
      return null;
    }
    org = dbManager.personalOrgDomain(userId);
  }

  const config = await dbManager.getConfigByKeyAndOrg("ai_assistant", org);
  return (config?.value as AiAssistantConfig | undefined) ?? null;
}

/**
 * Attaches the settings of the site that owns a document to the document being served, so that a
 * client is told about that site and not about whichever one it reached the document through.
 */
export async function addAssistantConfigToDoc(dbManager: HomeDBManager, doc: Document): Promise<void> {
  // An unsaved fork's record names no site that governs it, so there is nothing here to tell a
  // client about.
  if (parseUrlId(doc.id).trunkId === NEW_DOCUMENT_CODE) { return; }
  // Optional all the way: a document need not arrive with its workspace and org loaded.
  const org = doc.workspace?.org;
  if (!org) { return; }
  try {
    const config = await getAssistantOrgConfig(dbManager, org.id);
    // Left absent when the site has no stored setting, so that the field never reads as a
    // promise that the assistant is on.
    if (config) { org.aiAssistant = config; }
  } catch (e) {
    // Never fail a document fetch over this - what is lost is the client's hint, not the
    // enforcement.
    log.error("addAssistantConfigToDoc failed to read the document site's assistant setting", e);
  }
}

export function getProviderFromHostname(url: string): AssistantProvider {
  const parsed = tryParseUrl(url);
  if (!parsed) { return null; }

  switch (parsed.hostname) {
    case "api.openai.com": {
      return "OpenAI";
    }
    default: {
      return "Unknown";
    }
  }
}

export function getUserHash(session: OptDocSession): string {
  const user = session.fullUser;
  // Make it a bit harder to guess the user ID.
  const salt = "7a8sb6987asdb678asd687sad6boas7f8b6aso7fd";
  const hashSource = `${user?.id} ${user?.ref} ${salt}`;
  const hash = createHash("sha256").update(hashSource).digest("base64");
  // So that if we get feedback about a user ID hash, we can
  // search for the hash in the logs to find the original user ID.
  log.rawInfo("getUserHash", {
    ...getLogMeta(session),
    userRef: user?.ref,
    hash,
  });
  return hash;
}

export class AssistantDisabledError extends ApiError {
  constructor() {
    super(
      "The AI Assistant has been turned off for this site. " +
      "An owner of the site can turn it back on.",
      403,
    );
  }
}

export class NonRetryableError extends ApiError {}

export class TokensExceededError extends NonRetryableError {}

export class TokensExceededFirstMessageError extends TokensExceededError {
  constructor() {
    super(
      "Sorry, there's too much information for the AI to process. " +
      "You'll need to either shorten your message or delete some columns.",
      400,
      {
        code: "ContextLimitExceeded",
      },
    );
  }
}

export class TokensExceededLaterMessageError extends TokensExceededError {
  constructor() {
    super(
      "Sorry, there's too much information for the AI to process. " +
      "You'll need to either shorten your message, restart the conversation, or delete some columns.",
      400,
      {
        code: "ContextLimitExceeded",
      },
    );
  }
}

export class QuotaExceededError extends NonRetryableError {
  constructor() {
    super(
      "Sorry, the assistant is facing some long term capacity issues. " +
      "Maybe try again tomorrow.",
      503,
    );
  }
}

export class RetryableError extends Error {
  constructor(message: string) {
    super(
      "Sorry, the assistant is unavailable right now. " +
      "Try again in a few minutes.\n\n" +
      "```\n(" + message + ")\n```",
    );
  }
}
