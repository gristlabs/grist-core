import { marked } from "marked";

export const renderer = new marked.Renderer();

renderer.image = ({ href, title }) => {
  let classes = "doc-tutorial-popup-thumbnail";
  const hash = href?.split("#")?.[1];
  if (hash) {
    const extraClass = `doc-tutorial-popup-thumbnail-${hash}`;
    classes += ` ${extraClass}`;
  }
  return `<button type="button" class="${classes}">
  <img src="${href}" alt="${title ?? ""}" title="${title ?? ""}" />
  <div class="doc-tutorial-popup-thumbnail-icon-wrapper">
    <div class="doc-tutorial-popup-thumbnail-icon"></div>
  </div>
</button>`;
};

renderer.link = ({ href, text }) => {
  return `<a href="${href}" target="_blank">${text}</a>`;
};
