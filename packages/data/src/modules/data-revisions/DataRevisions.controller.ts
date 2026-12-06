import { createDataEndpointRegistries, type Context } from "#/BuildHandler.js";
import {
    ApiResponse,
    ResponseEffects,
    type EndpointActions
} from "@pomi/api-core";
import contract from "./DataRevisions.contract.js";
import { getDataRevisions } from "./DataRevisions.service.js";

type Actions = EndpointActions<typeof contract, unknown, Context>;
const get: Actions["get"] = async (ctx, input) =>
    ApiResponse.ok(await getDataRevisions(ctx.prisma, input.query), [
        ResponseEffects.setHeader("Cache-Control", "no-store")
    ]);
const { router, registry, authRegistry } = createDataEndpointRegistries(
    contract,
    { get }
);
export default { contracts: contract, router, registry, authRegistry };
