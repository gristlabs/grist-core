const path = require("path");

const ARIA_LABEL = "aria-label";
const ARIA_LABEL_LEN = ARIA_LABEL.length;
const LABELLEDBY_SUFFIX = "ledby";
const LABELLEDBY_SUFFIX_LEN = LABELLEDBY_SUFFIX.length;

module.exports = {
  rules: {
    "makeT-filename": {
      meta: {
        type: "problem",
        docs: {
          description:
            "Enforce that `makeT()` is called with the filename (without extension) as its first argument when its result is assigned to `t`",
        },
        fixable: "code",
        schema: [],
        messages: {
          mismatch:
            "makeT() argument '{{actual}}' does not match the filename '{{expected}}'",
        },
      },
      create(context) {
        const filename = context.filename;
        const expected = path.basename(filename, path.extname(filename));

        return {
          CallExpression(node) {
            if (
              node.callee.type === "Identifier" &&
              node.callee.name === "makeT" &&
              node.parent.type === "VariableDeclarator" &&
              node.parent.id.name === "t" &&
              node.arguments.length === 1 &&
              node.arguments[0].type === "Literal" &&
              typeof node.arguments[0].value === "string" &&
              node.arguments[0].value !== expected
            ) {
              context.report({
                node: node.arguments[0],
                messageId: "mismatch",
                data: {
                  actual: node.arguments[0].value,
                  expected,
                },
                *fix(fixer) {
                  yield fixer.replaceText(node.arguments[0], `"${expected}"`);
                }
              });
            }
          },
        };
      },
    },
    "no-aria-label": {
      meta: {
        type: "problem",
        docs: {
          description: "Disallow aria-label and aria-labelledby attributes",
        },
        schema: [],
        messages: {
          forbiddenLabel:
            "Avoid using aria-label directly to prevent mistakes. Use the `a11yLabels.ts` or the `visuallyHidden` helpers.",
          forbiddenLabelledBy:
            "Avoid using aria-labelledby directly to prevent mistakes. Use the `a11yLabels.ts` helpers.",
        },
      },
      create(context) {
        // Just read the source code text and scan for "aria-label" and "aria-labelledby".
        // Fast way to make sure it's not used, at the cost of also raising errors
        // when written in comments.
        return {
          Program() {
            const sourceCode = context.sourceCode;
            const text = sourceCode.getText();
            let from = 0;
            for (;;) {
              const index = text.indexOf(ARIA_LABEL, from);
              if (index === -1) {
                return;
              }
              const labelledBy = text.startsWith(LABELLEDBY_SUFFIX, index + ARIA_LABEL_LEN);
              const end = index + ARIA_LABEL_LEN + (labelledBy ? LABELLEDBY_SUFFIX_LEN : 0);
              from = end;
              context.report({
                loc: {
                  start: sourceCode.getLocFromIndex(index),
                  end: sourceCode.getLocFromIndex(end),
                },
                messageId: labelledBy ? "forbiddenLabelledBy" : "forbiddenLabel",
              });
            }
          },
        };
      },
    },
  },
};
