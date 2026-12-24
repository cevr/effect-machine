import { Match, Predicate, Schema, SchemaAST } from "effect";

/** `Schema.Json` is a declaration too, and it is JSON already. */
const jsonCodecs = new Set(
  [Schema.Json, Schema.MutableJson].map(({ ast }) => ast.annotations?.["toCodecJson"]),
);

/** The first part of the encoded form that JSON cannot carry, or `undefined`. */
export const findNotJson = (root: SchemaAST.AST): string | undefined => {
  const seen = new Set<SchemaAST.AST>();
  const visitAll = (nodes: ReadonlyArray<SchemaAST.AST>, path: string): string | undefined => {
    for (const node of nodes) {
      const found = visit(node, path);
      if (found !== undefined) return found;
    }
    return undefined;
  };
  const visit = (node: SchemaAST.AST, path: string): string | undefined => {
    if (seen.has(node)) return undefined;
    seen.add(node);
    const found = (what: string): string => `${path} encodes to ${what}`;
    return Match.value(node).pipe(
      Match.tag("Objects", ({ propertySignatures, indexSignatures }) => {
        for (const { name, type } of propertySignatures) {
          const inside = visit(type, `${path}.${String(name)}`);
          if (inside !== undefined) return inside;
        }
        return visitAll(
          indexSignatures.map(({ type }) => type),
          `${path}[key]`,
        );
      }),
      Match.tag("Arrays", ({ elements, rest }) => visitAll([...elements, ...rest], `${path}[]`)),
      Match.tag("Union", ({ types }) => visitAll(types, path)),
      Match.tag("Suspend", ({ thunk }) => visit(SchemaAST.toEncoded(thunk()), path)),
      Match.tag("Declaration", ({ annotations }) => {
        const codec = annotations?.["toCodecJson"];
        if (codec !== undefined && jsonCodecs.has(codec)) return undefined;
        return found("a class or a custom type");
      }),
      Match.tag("Literal", ({ literal }) => {
        if (Predicate.isBigInt(literal)) return found("BigInt");
        return undefined;
      }),
      Match.tag(
        "Any",
        "BigInt",
        "ObjectKeyword",
        "Symbol",
        "Undefined",
        "UniqueSymbol",
        "Unknown",
        "Void",
        ({ _tag }) => found(_tag),
      ),
      Match.orElse(() => undefined),
    );
  };
  return visit(SchemaAST.toEncoded(root), "");
};
