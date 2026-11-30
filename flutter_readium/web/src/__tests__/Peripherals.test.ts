/**
 * @jest-environment jsdom
 */
import Peripherals from "../utils/Peripherals";

describe("Peripherals", () => {
  let moveTo: jest.Mock;
  let goProgression: jest.Mock;
  let p: Peripherals;

  beforeEach(() => {
    moveTo = jest.fn();
    goProgression = jest.fn();
    p = new Peripherals({ moveTo, goProgression });
    p.observe(window);
  });

  afterEach(() => {
    p.destroy();
    document.body.innerHTML = "";
  });

  // Dispatched from an element so the event bubbles to window, like Flutter's DOM.
  function press(code: string, from: Element = document.body, init: KeyboardEventInit = {}) {
    const e = new KeyboardEvent("keydown", { code, bubbles: true, cancelable: true, ...init });
    from.dispatchEvent(e);
    return e;
  }

  it("turns the page on arrows and Space", () => {
    expect(press("ArrowRight").defaultPrevented).toBe(true);
    press("ArrowLeft");
    press("Space");
    expect(moveTo.mock.calls).toEqual([["right"], ["left"]]);
    expect(goProgression).toHaveBeenCalledTimes(1);
  });

  it("turns one page while Space is held", () => {
    press("Space");
    expect(press("Space", document.body, { repeat: true }).defaultPrevented).toBe(true);
    expect(goProgression).toHaveBeenCalledTimes(1);
  });

  it.each(["input", "textarea", "select"])("ignores keys typed into a %s", (tag) => {
    const field = document.body.appendChild(document.createElement(tag));
    const e = press("Space", field);
    press("ArrowRight", field);
    expect(goProgression).not.toHaveBeenCalled();
    expect(moveTo).not.toHaveBeenCalled();
    expect(e.defaultPrevented).toBe(false);
  });

  it("leaves Space to a focused button", () => {
    const button = document.body.appendChild(document.createElement("button"));
    expect(press("Space", button).defaultPrevented).toBe(false);
    expect(goProgression).not.toHaveBeenCalled();
  });

  it("ignores keys typed into a lower-case XHTML input", () => {
    const doc = document.implementation.createDocument("http://www.w3.org/1999/xhtml", "html");
    const field = doc.documentElement.appendChild(doc.createElementNS("http://www.w3.org/1999/xhtml", "input"));
    expect(field.tagName).toBe("input");
    p.observe(doc);
    field.dispatchEvent(new KeyboardEvent("keydown", { code: "ArrowRight", bubbles: true, cancelable: true }));
    expect(moveTo).not.toHaveBeenCalled();
  });

  it("stops listening when the attached navigator is destroyed", async () => {
    const nav = { destroy: jest.fn(async () => {}) };
    p.destroy();
    p.attachTo(nav);
    press("ArrowRight");
    await nav.destroy();
    press("ArrowRight");
    expect(moveTo).toHaveBeenCalledTimes(1);
  });

  it("ignores keys typed into contenteditable", () => {
    const div = document.body.appendChild(document.createElement("div"));
    // jsdom does not implement isContentEditable.
    Object.defineProperty(div, "isContentEditable", { value: true });
    press("ArrowLeft", div);
    expect(moveTo).not.toHaveBeenCalled();
  });

  it("ignores keys an earlier capture listener already handled", () => {
    const handled = (e: Event) => e.preventDefault();
    window.addEventListener("keydown", handled, true);
    try {
      press("Space");
      press("ArrowDown");
    } finally {
      window.removeEventListener("keydown", handled, true);
    }
    expect(goProgression).not.toHaveBeenCalled();
    expect(moveTo).not.toHaveBeenCalled();
  });

  it.each(["ctrlKey", "altKey", "metaKey", "shiftKey"])("ignores keys with %s", (modifier) => {
    press("ArrowRight", document.body, { [modifier]: true });
    press("Space", document.body, { [modifier]: true });
    expect(moveTo).not.toHaveBeenCalled();
    expect(goProgression).not.toHaveBeenCalled();
  });

  it("does not act on keyup", () => {
    document.body.dispatchEvent(new KeyboardEvent("keyup", { code: "Space", bubbles: true }));
    expect(goProgression).not.toHaveBeenCalled();
  });

  it("stops listening after destroy", () => {
    p.destroy();
    press("ArrowRight");
    press("Space");
    expect(moveTo).not.toHaveBeenCalled();
    expect(goProgression).not.toHaveBeenCalled();
  });
});
