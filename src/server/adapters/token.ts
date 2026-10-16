import { randomBytes } from "node:crypto";

/** A new unpersisted bearer secret for each server launch. */
export const makeLaunchToken = (): string =>
    randomBytes(32).toString("base64url");