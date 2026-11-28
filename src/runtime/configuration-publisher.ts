import { runPublisherHelper, type PublisherHelperResult } from "./configuration-publisher-process.js";

export type ConfigurationPublicationOutcome =
  | Readonly<{ outcome: "published" }>
  | Readonly<{ outcome: "published-cleanup-warning"; reason: string }>
  | Readonly<{ outcome: "not-published"; reason: string }>
  | Readonly<{ outcome: "indeterminate"; reason: string }>;

export type ConfigurationPathValidation =
  | Readonly<{ outcome: "ready" }>
  | Readonly<{ outcome: "not-published"; reason: string }>;

/** Checks path type and filesystem support before a configuration document is read for editing. */
export async function validateConfigurationPath(configPath: string): Promise<ConfigurationPathValidation> {
  const result = await runPublisherHelper(configPath, undefined, "--validate");
  if (result?.outcome === "ready") return result;
  return {
    outcome: "not-published",
    reason: result && "reason" in result ? result.reason : "The native publisher could not validate the configuration path."
  };
}

/** Publishes serialized configuration bytes using the packaged platform adapter. */
export async function publishConfiguration(
  configPath: string,
  content: string | Buffer
): Promise<ConfigurationPublicationOutcome> {
  const result: PublisherHelperResult | undefined = await runPublisherHelper(
    configPath,
    Buffer.from(content),
    "--publish"
  );
  if (result && "outcome" in result && result.outcome !== "ready") return result;
  return { outcome: "indeterminate", reason: "The native publisher returned an invalid publication result." };
}
