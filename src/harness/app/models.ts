import {
    HARNESS_NAMES,
    type HarnessModelCatalog,
    type HarnessModelListing,
    type HarnessProbe,
} from "../ports.ts";
import { errorMessage } from "../../shared/error.ts";

/** Inspect every supported harness independently, retaining partial results. */
export const listHarnessModels = async (
    probe: Pick<HarnessProbe, "installed">,
    catalog: HarnessModelCatalog,
    signal?: AbortSignal,
): Promise<ReadonlyArray<HarnessModelListing>> =>
    Promise.all(
        HARNESS_NAMES.map(async (harness): Promise<HarnessModelListing> => {
            signal?.throwIfAborted();
            const installed = await probe.installed(harness, signal);
            signal?.throwIfAborted();
            if (!installed.ok) {
                return {
                    harness,
                    status: "unavailable",
                    models: [],
                    message: installed.message,
                };
            }
            try {
                const models = await catalog.list(harness, signal);
                signal?.throwIfAborted();
                return { harness, status: "available", models };
            } catch (error) {
                signal?.throwIfAborted();
                return {
                    harness,
                    status: "error",
                    models: [],
                    message: errorMessage(error),
                };
            }
        }),
    );

export const renderHarnessModels = (
    listings: ReadonlyArray<HarnessModelListing>,
): string =>
    listings
        .map((listing) => {
            if (listing.status !== "available") {
                return `${listing.harness}: ${listing.status} (${listing.message})`;
            }
            return [
                `${listing.harness}:`,
                ...(listing.models.length === 0
                    ? ["  No models reported."]
                    : listing.models.map(
                          (model) =>
                              `  ${model.id}${model.name === undefined ? "" : `  ${model.name}`}`,
                      )),
            ].join("\n");
        })
        .join("\n\n") + "\n";