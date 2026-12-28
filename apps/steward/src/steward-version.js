// Node's native ESM loader requires the JSON attribute. The Worker and Node
// bundles inline the same package metadata.
import pkg from "../package.json" with { type: "json" };
export const stewardVersion = pkg.version;
