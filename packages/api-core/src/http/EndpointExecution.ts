import type { Request } from "express";
import type z from "zod";
import type { EndpointResponsesSchema } from "./EndpointContract.js";

export type EndpointResponse = z.infer<EndpointResponsesSchema>;
export type SerializedJsonResponse = {
    kind: "serialized-json";
    body: Buffer;
    etag: string;
};
export type EndpointExecution = EndpointResponse | SerializedJsonResponse;
export type EndpointExecutor = (input: {
    operationId: string;
    method: string;
    path: string;
    input: unknown;
    request: Request;
    execute: (signal?: AbortSignal) => Promise<EndpointResponse>;
    serialize: (body: unknown) => Buffer;
}) => Promise<EndpointExecution>;

export function serializeJson(body: unknown, request: Request) {
    let json = JSON.stringify(
        body,
        request.app.get("json replacer"),
        request.app.get("json spaces")
    );
    if (request.app.get("json escape"))
        json = json.replace(/[<>&]/g, (character) => {
            return `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`;
        });
    return Buffer.from(json);
}
