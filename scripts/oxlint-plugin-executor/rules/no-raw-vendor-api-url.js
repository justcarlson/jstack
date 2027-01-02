import { isDeclarationFile, toRepoRelative } from "../utils.js";

const message = "Use a typed SDK or MCP gateway instead of a raw vendor API URL.";
const vendor =
  /(?:^|[^\w.-])api\.(?:cloudflare|tailscale|github)\.com(?=[:/?#\s]|$)|\/(?:api2\/json|proxy\/network\/integration\/v1)(?=[/?#\s]|$)/i;
const samples = /(?:^|\/)(?:tests?|fixtures?|__tests__|__fixtures__)\/|\.(?:test|spec)\./;

export default {
  meta: { type: "problem", docs: { description: message } },
  create(context) {
    const file = toRepoRelative(context.filename);
    if (isDeclarationFile(file) || /\.d\.[cm]ts$/.test(file) || samples.test(file)) return {};
    function check(node, text) {
      if (typeof text === "string" && vendor.test(text)) context.report({ node, message });
    }
    return {
      Literal(node) {
        check(node, node.value);
      },
      TemplateElement(node) {
        check(node, node.value.cooked ?? node.value.raw);
      },
    };
  },
};
