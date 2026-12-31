import { describe, expect, test } from "bun:test";
import {
  sanitizeGeminiToolParameters,
  sanitizeGeminiToolParametersWithReport,
} from "../../../src/adapters/google-tool-schema";

function countSchemaNodes(value: unknown): number {
  if (!value || typeof value !== "object" || Array.isArray(value)) return 0;
  const schema = value as Record<string, unknown>;
  let count = 1;
  if (schema.properties && typeof schema.properties === "object" && !Array.isArray(schema.properties)) {
    for (const child of Object.values(schema.properties)) count += countSchemaNodes(child);
  }
  if (schema.items !== undefined) count += countSchemaNodes(schema.items);
  return count;
}

/**
 * Gemini rejects an array declaration that carries no `items` (#5689), which fails the whole tool
 * request. Returns the path of every emitted array that lacks them, walking the same places as
 * `countSchemaNodes`.
 */
function findArraysWithoutItems(value: unknown, path = "root"): string[] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return [];
  const schema = value as Record<string, unknown>;
  const offenders = schema.type === "array" && schema.items === undefined ? [path] : [];
  if (schema.properties && typeof schema.properties === "object" && !Array.isArray(schema.properties)) {
    for (const [name, child] of Object.entries(schema.properties)) {
      offenders.push(...findArraysWithoutItems(child, `${path}.${name}`));
    }
  }
  offenders.push(...findArraysWithoutItems(schema.items, `${path}.items`));
  return offenders;
}

describe("sanitizeGeminiToolParameters", () => {
  test("drops JSON-Schema keywords outside Google's documented function-schema subset", () => {
    const out = sanitizeGeminiToolParameters({
      $schema: "http://json-schema.org/draft-07/schema#",
      $id: "x",
      $comment: "c",
      type: "object",
      properties: {
        a: { type: "string", examples: ["x"], pattern: "^a$" },
        b: { type: "array", items: { type: "string" }, uniqueItems: true },
      },
      patternProperties: { "^x": { type: "string" } },
      if: { x: 1 },
      then: { y: 2 },
    });
    expect(out.$schema).toBeUndefined();
    expect(out.$id).toBeUndefined();
    expect(out.$comment).toBeUndefined();
    expect(out.patternProperties).toBeUndefined();
    expect(out.if).toBeUndefined();
    expect(out.then).toBeUndefined();
    const props = out.properties as Record<string, Record<string, unknown>>;
    expect(props.a.examples).toBeUndefined();
    expect(props.a.pattern).toBeUndefined();
    expect(props.b.uniqueItems).toBeUndefined();
    expect((props.b.items as Record<string, unknown>).type).toBe("string");
  });

  test("drops Codex's Responses-only encrypted marker recursively (issue #85)", () => {
    // Upstream codex stamps `encrypted: true` on v2 collaboration tool schemas
    // (spawn_agent/send_message/followup_task `message`); CCA 400s on the unknown name.
    const input = {
      type: "object",
      properties: {
        message: { type: "string", description: "...", encrypted: true },
        nested: {
          type: "object",
          properties: { inner: { type: "string", encrypted: false } },
        },
        list: { type: "array", items: { type: "string", encrypted: true } },
      },
      required: ["message"],
    };
    const before = JSON.stringify(input);
    const out = sanitizeGeminiToolParameters(input);
    const props = out.properties as Record<string, Record<string, unknown>>;
    expect(props.message.encrypted).toBeUndefined();
    expect(props.message.type).toBe("string");
    const inner = (props.nested.properties as Record<string, Record<string, unknown>>).inner;
    expect(inner.encrypted).toBeUndefined(); // `encrypted: false` is equally unsupported
    expect((props.list.items as Record<string, unknown>).encrypted).toBeUndefined();
    expect(out.required).toEqual(["message"]);
    expect(JSON.stringify(input)).toBe(before); // input object is never mutated
  });

  test("drops MCP header annotations that CCA rejects recursively", () => {
    const out = sanitizeGeminiToolParameters({
      type: "object",
      properties: {
        token: { type: "string", "x-mcp-header": "Authorization" },
        nested: {
          type: "object",
          properties: {
            trace: { type: "string", "x-mcp-header": "X-Trace-Id" },
          },
        },
        headers: {
          type: "array",
          items: { type: "string", "x-mcp-header": true },
        },
      },
    });
    const props = out.properties as Record<string, Record<string, unknown>>;
    expect(props.token["x-mcp-header"]).toBeUndefined();
    const nested = props.nested.properties as Record<string, Record<string, unknown>>;
    expect(nested.trace["x-mcp-header"]).toBeUndefined();
    expect((props.headers.items as Record<string, unknown>)["x-mcp-header"]).toBeUndefined();
    expect(props.token.type).toBe("string");
  });

  test("drops draft 2020-12 keywords outside OpenAPI 3.0 subset", () => {
    const out = sanitizeGeminiToolParameters({
      type: "object",
      $vocabulary: { "https://json-schema.org/draft/2020-12/vocab/core": true },
      $anchor: "root",
      properties: {
        payload: {
          type: "string",
          contentMediaType: "application/json",
          contentEncoding: "base64",
          contentSchema: { type: "object" },
          deprecated: true,
        },
        tuple: {
          type: "array",
          prefixItems: [{ type: "string" }, { type: "number" }],
          items: { type: "string" },
        },
        refLike: {
          $dynamicRef: "#node",
          $dynamicAnchor: "node",
          type: "object",
        },
      },
    });
    expect(out.$vocabulary).toBeUndefined();
    expect(out.$anchor).toBeUndefined();
    const props = out.properties as Record<string, Record<string, unknown>>;
    expect(props.payload.contentMediaType).toBeUndefined();
    expect(props.payload.contentEncoding).toBeUndefined();
    expect(props.payload.contentSchema).toBeUndefined();
    expect(props.payload.deprecated).toBeUndefined();
    expect(props.payload.type).toBe("string");
    expect(props.tuple.prefixItems).toBeUndefined();
    expect((props.tuple.items as Record<string, unknown>).type).toBe("string");
    expect(props.refLike.$dynamicRef).toBeUndefined();
    expect(props.refLike.$dynamicAnchor).toBeUndefined();
    expect(props.refLike.type).toBe("object");
  });

  test("collapses type arrays to a single nullable type", () => {
    const out = sanitizeGeminiToolParameters({
      type: "object",
      properties: { a: { type: ["string", "null"] } },
    });
    const a = (out.properties as Record<string, Record<string, unknown>>).a;
    expect(a.type).toBe("string");
    expect(a.nullable).toBe(true);
  });

  test("rewrites string const to enum and drops unsupported exclusive bounds", () => {
    const out = sanitizeGeminiToolParameters({
      type: "object",
      properties: {
        a: { const: "fixed" },
        n: { type: "number", exclusiveMinimum: 0, exclusiveMaximum: 10 },
      },
    });
    const props = out.properties as Record<string, Record<string, unknown>>;
    expect(props.a.enum).toEqual(["fixed"]);
    expect(props.a.const).toBeUndefined();
    expect(props.n.minimum).toBeUndefined();
    expect(props.n.maximum).toBeUndefined();
    expect(props.n.exclusiveMinimum).toBeUndefined();
  });

  test("deduplicates required names for Claude-on-Antigravity", () => {
    expect(sanitizeGeminiToolParameters({
      type: "object",
      properties: { query: { type: "string" } },
      required: ["query", "query", 42],
    }).required).toEqual(["query"]);
  });

  test("drops size constraints outside the strict Google allowlist", () => {
    const out = sanitizeGeminiToolParameters({
      type: "object",
      properties: {
        text: { type: "string", minLength: -1, maxLength: -2 },
        list: { type: "array", minItems: -1, maxItems: -2, items: { type: "string" } },
        object: { type: "object", minProperties: -1, maxProperties: -2, properties: {} },
        zeroIsValid: { type: "string", minLength: 0 },
      },
    });
    const props = out.properties as Record<string, Record<string, unknown>>;
    expect(props.text.minLength).toBeUndefined();
    expect(props.text.maxLength).toBeUndefined();
    expect(props.list.minItems).toBeUndefined();
    expect(props.list.maxItems).toBeUndefined();
    expect(props.object.minProperties).toBeUndefined();
    expect(props.object.maxProperties).toBeUndefined();
    expect(props.zeroIsValid.minLength).toBeUndefined();
  });

  test("collapses same-type enum anyOf branches for Claude-on-Antigravity", () => {
    const out = sanitizeGeminiToolParameters({
      type: "object",
      properties: {
        status: {
          description: "New status for the task",
          anyOf: [
            { type: "string", enum: ["pending", "in_progress", "completed"] },
            { type: "string", enum: ["deleted"] },
          ],
        },
      },
    });
    const status = (out.properties as Record<string, Record<string, unknown>>).status;
    expect(status).toEqual({
      description: "New status for the task",
      type: "string",
      enum: ["pending", "in_progress", "completed", "deleted"],
    });
  });

  test("collapses Serena nullable anyOf schemas for Claude-on-Antigravity", () => {
    const out = sanitizeGeminiToolParameters({
      type: "object",
      properties: {
        occurrence_ids: {
          anyOf: [
            { type: "array", items: { type: "string" } },
            { type: "null" },
          ],
          default: null,
          title: "Occurrence Ids",
          description: "Optional occurrence ids from a dry run.",
        },
      },
    });
    const occurrenceIds = (out.properties as Record<string, Record<string, unknown>>).occurrence_ids;
    expect(occurrenceIds).toEqual({
      type: "array",
      items: { type: "string" },
      nullable: true,
      description: "Optional occurrence ids from a dry run.",
    });
  });

  test("widens unsupported typed anyOf unions instead of forwarding a request-breaking schema", () => {
    const out = sanitizeGeminiToolParameters({
      type: "object",
      properties: {
        value: {
          description: "A string or number.",
          anyOf: [
            { type: "string", minLength: 1 },
            { type: "number", minimum: 0 },
          ],
        },
      },
    });
    const value = (out.properties as Record<string, Record<string, unknown>>).value;
    expect(value).toEqual({ description: "A string or number." });
  });

  test("enforces an object root without composition for Claude tool input schemas", () => {
    expect(sanitizeGeminiToolParameters({})).toEqual({
      type: "object",
      properties: {},
    });
    expect(sanitizeGeminiToolParameters({
      anyOf: [
        { type: "string" },
        { type: "number" },
      ],
    })).toEqual({
      type: "object",
      properties: {},
    });
  });

  test("emits only the documented Google function-schema allowlist recursively", () => {
    const out = sanitizeGeminiToolParameters({
      type: "object",
      title: "Dropped root title",
      default: {},
      futureKeyword: { surprise: true },
      properties: {
        safe: {
          type: "string",
          description: "Kept description",
          format: "date-time",
          title: "Dropped nested title",
          default: "x",
          pattern: "^x$",
          minLength: 1,
          "x-future-keyword": true,
        },
        title: { type: "string" },
      },
    });
    expect(out).toEqual({
      type: "object",
      properties: {
        safe: {
          type: "string",
          description: "Kept description",
          format: "date-time",
        },
        title: { type: "string" },
      },
    });
  });

  test("falls back to an open object schema when hostile refs cannot be decoded", () => {
    expect(sanitizeGeminiToolParameters({
      $ref: "#/$defs/%E0%A4%A",
      $defs: { safe: { type: "string" } },
    })).toEqual({
      type: "object",
      properties: {},
    });
  });

  test("never leaks the internal null type used while normalizing unions", () => {
    const out = sanitizeGeminiToolParameters({
      type: "object",
      properties: {
        impossible: {
          anyOf: [
            { type: "null", enum: ["x"] },
            { type: "null", enum: ["y"] },
          ],
        },
      },
    });
    expect((out.properties as Record<string, unknown>).impossible).toEqual({});
  });

  test("preserves property names that overlap JavaScript prototype keys", () => {
    const properties = JSON.parse('{"__proto__":{"type":"string"},"constructor":{"type":"number"}}');
    const out = sanitizeGeminiToolParameters({ type: "object", properties });
    const sanitized = out.properties as Record<string, unknown>;
    expect(Object.prototype.hasOwnProperty.call(sanitized, "__proto__")).toBe(true);
    expect(sanitized.__proto__).toEqual({ type: "string" });
    expect(sanitized.constructor).toEqual({ type: "number" });
  });

  test("inlines $refs that point into properties, items and nested definitions", () => {
    const point = { type: "object", properties: { x: { type: "number" } }, required: ["x"] };
    expect(sanitizeGeminiToolParameters({
      type: "object",
      properties: {
        from: point,
        to: { $ref: "#/properties/from" },
        x: { $ref: "#/properties/from/properties/x" },
        "a/b~c": { type: "array", items: { type: "string" } },
        tag: { $ref: "#/properties/a~1b~0c/items" },
        size: { $ref: "#/$defs/Box/properties/size" },
        missing: { $ref: "#/properties/nowhere" },
      },
      $defs: { Box: { type: "object", properties: { size: { type: "integer" } } } },
    })).toEqual({
      type: "object",
      properties: {
        from: point, to: point, x: { type: "number" },
        "a/b~c": { type: "array", items: { type: "string" } }, tag: { type: "string" },
        size: { type: "integer" }, missing: {},
      },
    });
  });

  test("a property that refers back to itself is expanded once", () => {
    expect(sanitizeGeminiToolParameters({
      type: "object",
      properties: { tree: { type: "object", properties: { child: { $ref: "#/properties/tree" } } } },
    })).toEqual({
      type: "object",
      properties: { tree: { type: "object", properties: { child: { type: "object", properties: { child: {} } } } } },
    });
  });

  test("inlines local $ref into $defs and removes the defs bag", () => {
    const out = sanitizeGeminiToolParameters({
      type: "object",
      properties: { node: { $ref: "#/$defs/Node" } },
      $defs: { Node: { type: "object", properties: { id: { type: "string" } } } },
    });
    expect(out.$defs).toBeUndefined();
    const node = (out.properties as Record<string, Record<string, unknown>>).node;
    expect(node.type).toBe("object");
    expect((node.properties as Record<string, Record<string, unknown>>).id.type).toBe("string");
  });

  test("does not enumerate unsupported definition keys for repeated refs", () => {
    let enumeratedDefinition = false;
    const definition = new Proxy({
      type: "object",
      properties: { id: { type: "string" } },
    }, {
      ownKeys() {
        enumeratedDefinition = true;
        throw new Error("enumerated the full definition");
      },
    });
    const out = sanitizeGeminiToolParameters({
      type: "object",
      properties: {
        first: { $ref: "#/$defs/Wide" },
        second: { $ref: "#/$defs/Wide" },
      },
      $defs: { Wide: definition },
    });
    const properties = out.properties as Record<string, Record<string, unknown>>;
    expect(enumeratedDefinition).toBe(false);
    expect(properties.first).toEqual({
      type: "object",
      properties: { id: { type: "string" } },
    });
    expect(properties.second).toEqual(properties.first);
  });

  test("widens recursive $refs without expanding sibling branches", () => {
    const out = sanitizeGeminiToolParameters({
      type: "object",
      properties: { tree: { $ref: "#/$defs/Tree" } },
      $defs: {
        Tree: {
          type: "object",
          properties: {
            left: { $ref: "#/$defs/Tree" },
            right: { $ref: "#/$defs/Tree" },
          },
        },
      },
    });
    const tree = (out.properties as Record<string, Record<string, unknown>>).tree;
    expect(tree.type).toBe("object");
    expect(tree.properties).toEqual({ left: {}, right: {} });
  });

  test("bounds acyclic shared-definition fan-out by node budget", () => {
    const defs: Record<string, unknown> = {};
    for (let index = 17; index >= 0; index--) {
      defs[`Node${index}`] = index === 17
        ? { type: "string" }
        : {
          type: "object",
          properties: {
            left: { $ref: `#/$defs/Node${index + 1}` },
            right: { $ref: `#/$defs/Node${index + 1}` },
          },
        };
    }

    const out = sanitizeGeminiToolParameters({
      type: "object",
      properties: { tree: { $ref: "#/$defs/Node0" } },
      $defs: defs,
    });
    expect(countSchemaNodes(out)).toBeLessThanOrEqual(1_024);
  });

  test("truncates wide properties without dangling required names", () => {
    const names = Array.from({ length: 2_000 }, (_, index) => `field_${index}`);
    const out = sanitizeGeminiToolParameters({
      type: "object",
      properties: Object.fromEntries(names.map(name => [name, { type: "string" }])),
      required: names,
    });
    const properties = out.properties as Record<string, unknown>;
    const retainedNames = Object.keys(properties);
    expect(retainedNames).toHaveLength(1_023);
    expect(out.required).toEqual(retainedNames);
    expect(Object.hasOwn(properties, names[1_023])).toBe(false);
    expect(countSchemaNodes(out)).toBe(1_024);
  });

  test("stops reading anyOf branches when the budget is exhausted", () => {
    const branches = Array.from({ length: 2_000 }, () => ({ type: "string" }));
    let readPastBudget = false;
    Object.defineProperty(branches, 1_022, {
      configurable: true,
      get() {
        readPastBudget = true;
        throw new Error("read past schema budget");
      },
    });

    const out = sanitizeGeminiToolParameters({
      type: "object",
      properties: {
        choice: {
          description: "kept",
          anyOf: branches,
        },
      },
    });
    const choice = (out.properties as Record<string, Record<string, unknown>>).choice;
    expect(readPastBudget).toBe(false);
    expect(choice).toEqual({ description: "kept" });
  });

  test("omits an array left without items after earlier traversal exhausts the budget", () => {
    const container: Record<string, unknown> = {
      type: "array",
      properties: Object.fromEntries(Array.from(
        { length: 1_022 },
        (_, index) => [`field_${index}`, { type: "string" }],
      )),
    };
    let readItems = false;
    Object.defineProperty(container, "items", {
      configurable: true,
      get() {
        readItems = true;
        throw new Error("read items past schema budget");
      },
    });

    const result = sanitizeGeminiToolParametersWithReport({
      type: "object",
      properties: { container },
    }, { endpointClass: "ai-studio" });
    const properties = result.parameters.properties as Record<string, Record<string, unknown>>;
    // The traversal stops before the `items` keyword is read, and the array it can no longer
    // complete is omitted rather than emitted without them.
    expect(readItems).toBe(false);
    expect(findArraysWithoutItems(result.parameters)).toEqual([]);
    expect(properties.container).toBeUndefined();
    expect(result.lossReport.categories["node-budget-widened"]).toBe(1);
  });

  test("charges synthesized array items to the node budget", () => {
    const names = Array.from({ length: 2_000 }, (_, index) => `field_${index}`);
    const result = sanitizeGeminiToolParametersWithReport({
      type: "object",
      properties: Object.fromEntries(names.map(name => [name, { type: "array" }])),
    }, { endpointClass: "ai-studio" });

    // Every retained array leaf costs two nodes: the leaf and the `items` synthesized for it, and no
    // retained leaf may be an array the budget left without them.
    expect(countSchemaNodes(result.parameters)).toBeLessThanOrEqual(1_024);
    expect(findArraysWithoutItems(result.parameters)).toEqual([]);
    const properties = result.parameters.properties as Record<string, Record<string, unknown>>;
    const retained = Object.keys(properties);
    expect(retained).toHaveLength(511);
    expect(retained.map(name => properties[name])).toEqual(
      retained.map(() => ({ type: "array", items: { type: "string" } })),
    );
    expect(result.lossReport.categories["node-budget-widened"]).toBeGreaterThan(0);
  });

  test("omits a nested array whose items cannot be completed inside the node budget", () => {
    // Each `grid` costs three nodes: the outer array, its inner array, and the item synthesized for
    // the inner one. The one-node `pad` property puts the boundary mid-grid, so the last grid can
    // complete neither level: the inner array is omitted for want of an item node and the outer one
    // follows it, rather than the inner array being nested into a retained outer array without them.
    const properties: Record<string, unknown> = { pad: { type: "string" } };
    for (let index = 0; index < 2_000; index++) {
      properties[`grid_${index}`] = { type: "array", items: { type: "array" } };
    }
    const result = sanitizeGeminiToolParametersWithReport({
      type: "object",
      properties,
    }, { endpointClass: "ai-studio" });

    expect(countSchemaNodes(result.parameters)).toBeLessThanOrEqual(1_024);
    // The inner array cannot pay for its item node, so it is omitted; the outer array that lost its
    // `items` this way is omitted with it instead of being retained bare.
    expect(findArraysWithoutItems(result.parameters)).toEqual([]);
    const retained = result.parameters.properties as Record<string, Record<string, unknown>>;
    expect(Object.keys(retained)).toHaveLength(341);
    expect(retained.pad).toEqual({ type: "string" });
    expect(retained.grid_339).toEqual({
      type: "array",
      items: { type: "array", items: { type: "string" } },
    });
    expect(retained.grid_340).toBeUndefined();
    expect(result.lossReport.categories["node-budget-widened"]).toBe(1);
  });

  test("falls back to an object schema for non-object input", () => {
    expect(sanitizeGeminiToolParameters(undefined)).toEqual({ type: "object", properties: {} });
    expect(sanitizeGeminiToolParameters("nope")).toEqual({ type: "object", properties: {} });
  });

  test("materializes items on an array left without them (issue #5689)", () => {
    const result = sanitizeGeminiToolParametersWithReport({
      type: "object",
      required: ["values"],
      properties: { values: { type: "array" } },
    }, { endpointClass: "ai-studio" });
    const values = (result.parameters.properties as Record<string, Record<string, unknown>>).values;
    expect(values.items).toEqual({ type: "string" });
    expect(values).toEqual({ type: "array", items: { type: "string" } });
    // Gemini needs the item type present; adding it widens nothing, so `lossy` stays false.
    expect(result.lossReport.lossy).toBe(false);
    expect(result.lossReport.categories).toEqual({});
  });

  test("materializes items for an array nested in array items", () => {
    const out = sanitizeGeminiToolParameters({
      type: "object",
      properties: { grid: { type: "array", items: { type: "array" } } },
    });
    const grid = (out.properties as Record<string, Record<string, unknown>>).grid;
    expect(grid).toEqual({ type: "array", items: { type: "array", items: { type: "string" } } });
  });

  test("materializes items when a tuple's prefix list is dropped", () => {
    const result = sanitizeGeminiToolParametersWithReport({
      type: "object",
      properties: { pair: { type: "array", items: [{ type: "string" }, { type: "number" }] } },
    }, { endpointClass: "ai-studio" });
    const pair = (result.parameters.properties as Record<string, Record<string, unknown>>).pair;
    expect(pair).toEqual({ type: "array", items: { type: "string" } });
    expect(result.lossReport.categories).toEqual({ "tuple-prefix-dropped": 1 });
  });

  test("materializes items for an array collapsed from a nullable anyOf", () => {
    const out = sanitizeGeminiToolParameters({
      type: "object",
      properties: { ids: { anyOf: [{ type: "array" }, { type: "null" }] } },
    });
    expect((out.properties as Record<string, Record<string, unknown>>).ids).toEqual({
      type: "array",
      items: { type: "string" },
      nullable: true,
    });
  });

  test("leaves valid array items unchanged", () => {
    const out = sanitizeGeminiToolParameters({
      type: "object",
      properties: {
        list: { type: "array", items: { type: "integer", description: "kept" }, minItems: 1 },
        enumList: { type: "array", items: { enum: ["a", "b"] } },
      },
    });
    const props = out.properties as Record<string, Record<string, unknown>>;
    expect(props.list).toEqual({ type: "array", items: { type: "integer", description: "kept" } });
    expect(props.enumList).toEqual({ type: "array", items: { enum: ["a", "b"] } });
  });

  test("does not add items to a non-array property", () => {
    const out = sanitizeGeminiToolParameters({
      type: "object",
      properties: {
        text: { type: "string" },
        widened: {},
        nested: { type: "object", properties: { inner: { type: "array" } } },
      },
    });
    const props = out.properties as Record<string, Record<string, unknown>>;
    expect(Object.hasOwn(props.text, "items")).toBe(false);
    expect(Object.hasOwn(props.widened, "items")).toBe(false);
    expect(Object.hasOwn(props.nested, "items")).toBe(false);
    const inner = (props.nested.properties as Record<string, Record<string, unknown>>).inner;
    expect(inner.items).toEqual({ type: "string" });
  });
});
