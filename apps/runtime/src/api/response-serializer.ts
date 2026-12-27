import type { FastifySerializerCompiler } from "fastify";
import { ResponseSerializationError } from "fastify-type-provider-zod";
import { safeParse, type $ZodType } from "zod/v4/core";

/**
 * An answer is parsed by its schema before it is written, so a field the handler left out gets the schema's default: stored
 * JSON is older than some fields, another service's answer may lack them. The provider's own serializer (7.0) runs the schema
 * backwards, zod's `encode`, where a missing field is an error whatever its default, and the answer a 500.
 */
export const parsedResponseSerializer: FastifySerializerCompiler<$ZodType> = ({ schema, method, url }) => (data) => {
  const result = safeParse(schema, data);
  if (!result.success) throw new ResponseSerializationError(method, url, { cause: result.error });
  return JSON.stringify(result.data);
};
