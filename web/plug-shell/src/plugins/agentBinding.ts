import type { Ontology } from "../api/types";
import { object } from "../ontology/schema";

/** Binding keys are space-specific. Older directories use provider and model. */
export function agentBinding(ontology: Ontology, type: string) {
  const bindings = ontology.plugins?.["plug.agents"]?.bindings;
  if (!Array.isArray(bindings)) return;
  for (const value of bindings) {
    const { node_types, provider, id_field, runtime_fields } = object(value);
    if (Array.isArray(node_types) && node_types.includes(type) && typeof id_field === "string" && typeof provider === "string") {
      const fields = Array.isArray(runtime_fields)
        ? runtime_fields.filter((key): key is string => typeof key === "string")
        : ["provider", "model"];
      return { provider, id: id_field, fields: new Set([id_field, ...fields]) };
    }
  }
}
