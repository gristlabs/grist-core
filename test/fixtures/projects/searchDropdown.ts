import { dropdownWithSearch } from "app/client/ui/searchDropdown";
import { testId } from "app/client/ui2018/cssVars";
import { initGristStyles } from "test/fixtures/projects/helpers/gristStyles";
import { withLocale } from "test/fixtures/projects/helpers/withLocale";

import { dom, styled } from "grainjs";

const options = [
  "Foo", "Bar",
  "Fusion", "Maya", "Santa", "Alice", "Bob", "Sam", "Clara", "Tarzan",
  "Apple", "Microsoft", "Bill Gates", "Elon Musk", "Klimt", "Goran", "Vengo",
  "Bach", "Otello", "Romeo", "Juliet", "Grease", "Stencil", "Yahoo", "AOL", "Bing", "Google",
  "Meta", "Metaverse", "Zoro", "Atom", "Tesla", "Lenovo",
  "A very very long even longer than that nameeeeeee " +
  "A very very long even longer than that nameeeeeee",
];

const groupedOptions = [
  {
    heading: "Shared users",
    options: [
      "are@example.com Viewer",
      "hello@example.com Viewer",
      "editor@example.com Viewer",
    ],
  },
  {
    heading: "Example Users",
    options: [
      "Owner owner@example.com Owner",
      "Editor 1 editor1@example.com Editor",
      "Editor 2 editor2@example.com Editor",
    ],
  },
];

function setupTest() {
  const logElem = dom("div");

  const addDropdown = () => dropdownWithSearch<string>({
    options: () => options,
    action: val => logElem.appendChild(cssLogEntry(`click: ${val}`, testId("logs"))),
  });

  const addGroupedDropdown = () => dropdownWithSearch<string>({
    options: () => groupedOptions,
    action: val => logElem.appendChild(cssLogEntry(`click: ${val}`, testId("logs"))),
    heading: "View as",
  });

  const resetBtn = () => dom("button", dom.on("click", () => {
    while (logElem.firstChild) { logElem.firstChild.remove(); }
  }), "Reset", { style: "width: 50px" }, testId("reset"));

  return cssTestBox(

    cssExample(
      "searchableDropdown with a plain button",
      dom(
        "button", "Add column",
        addDropdown(),
      ),
    ),

    cssExample(
      "searchableDropdown with groups",
      dom(
        "button", "View as",
        addGroupedDropdown(),
      ),
    ),

    dom("h3", "Logs: "), resetBtn(),
    logElem,
  );
}

const cssTestBox = styled("div", `
  display: flex;
  flex-direction: column;
  margin: 40px;
  max-width: 600px;
`);

const cssLogEntry = styled("p", `
  color: red;
`);

const cssExample = styled("div", `
  margin: 16px;
`);

initGristStyles();
void withLocale(() => dom.update(document.body, setupTest()));
