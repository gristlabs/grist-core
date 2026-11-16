import { RuleTester } from "eslint";
import localRules from "eslint-rules/local-rules";

const ruleTester = new RuleTester();

ruleTester.run(
  "no-aria-label",
  localRules.rules["no-aria-label"] as any,
  {
    valid: [
      {
        name: "passes when the attribute is absent",
        code: `const label = "Save";`,
      },
      {
        name: "passes when a different aria attribute is present",
        code: `dom("div", { "aria-describedby": "hint" });`,
      },
    ],
    invalid: [
      {
        name: "fails when aria-label is a string",
        code: `dom.attr("aria-label", label);`,
        errors: [{ messageId: "forbiddenLabel", line: 1 }],
      },
      {
        name: "fails when aria-label is only in a comment",
        code: `// <nav[aria-label]>\nconst x = 1;`,
        errors: [{ messageId: "forbiddenLabel", line: 1 }],
      },
      {
        name: "fails when aria-labelledby is a string",
        code: `dom("div", { "aria-labelledby": "section-label" }, "aria-labelledby");`,
        errors: [
          { messageId: "forbiddenLabelledBy", line: 1 },
          { messageId: "forbiddenLabelledBy", line: 1 },
        ],
      },
      {
        name: "fails when aria-labelledby is only in a comment",
        code: `// Groups use aria-labelledby, not a free-standing name.\nconst id = "aria-labelledby";`,
        errors: [
          { messageId: "forbiddenLabelledBy", line: 1 },
          { messageId: "forbiddenLabelledBy", line: 2 },
        ],
      },
      {
        name: "reports each aria-label and aria-labelledby occurrence",
        code: `const a = { "aria-labelledby": "x", "aria-label": "y" };\n// aria-label again`,
        errors: [
          { messageId: "forbiddenLabelledBy", line: 1 },
          { messageId: "forbiddenLabel", line: 1 },
          { messageId: "forbiddenLabel", line: 2 },
        ],
      },
    ],
  },
);

console.info("✅ no-aria-label-rule: All tests passed!");
