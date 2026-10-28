const WRAP_INDENT_PROPERTY = "--bb-wrap-indent";
const OVERLAY_SCROLLBAR_CLEARANCE_PX = 16;

export const SOURCE_CODE_WRAP_CSS = `
[data-overflow="wrap"] [data-code] {
  container-type: inline-size;
}
[data-overflow="wrap"] [data-content] > [data-line] {
  --bb-wrap-hang: min(var(${WRAP_INDENT_PROPERTY}, 0ch), 50cqi);
  padding-inline: calc(1ch + var(--bb-wrap-hang)) max(1ch, ${OVERLAY_SCROLLBAR_CLEARANCE_PX}px);
  text-indent: calc(-1 * var(--bb-wrap-hang));
}
`;

export function getLeadingIndentColumns(
  chunks: Iterable<string>,
  tabSize: number,
): number {
  let columns = 0;
  for (const chunk of chunks) {
    for (const character of chunk) {
      if (character === " ") {
        columns += 1;
      } else if (character === "\t") {
        columns += tabSize - (columns % tabSize);
      } else {
        return columns;
      }
    }
  }
  return columns;
}

function* readTextChunks(element: HTMLElement): Generator<string> {
  const walker = element.ownerDocument.createTreeWalker(
    element,
    NodeFilter.SHOW_TEXT,
  );
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    yield node.nodeValue ?? "";
  }
}

export function applySourceCodeWrapIndents(container: HTMLElement): void {
  const root = container.shadowRoot ?? container;
  const code = root.querySelector("[data-code]");
  if (!(code instanceof HTMLElement)) {
    return;
  }
  const tabSize = Number(getComputedStyle(code).tabSize);
  if (!Number.isInteger(tabSize) || tabSize < 1) {
    return;
  }
  for (const line of root.querySelectorAll<HTMLElement>(
    "[data-content] > [data-line]",
  )) {
    const columns = getLeadingIndentColumns(readTextChunks(line), tabSize);
    const indent = columns === 0 ? "" : `${columns}ch`;
    if (line.style.getPropertyValue(WRAP_INDENT_PROPERTY) === indent) {
      continue;
    }
    if (indent === "") {
      line.style.removeProperty(WRAP_INDENT_PROPERTY);
    } else {
      line.style.setProperty(WRAP_INDENT_PROPERTY, indent);
    }
  }
}
