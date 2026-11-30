// Peripherals based on XBReader
// copied from readium ts-toolkit test app vanilla

export interface PCallbacks {
  moveTo: (direction: 'left' | 'right' | 'up' | 'down') => void;
  goProgression: (backward: boolean) => void;
}

const directions: Record<string, 'left' | 'right' | 'up' | 'down'> = {
  ArrowLeft: 'left',
  ArrowRight: 'right',
  ArrowUp: 'up',
  ArrowDown: 'down',
};

/**
 * True for keys meant for the host app, not the reader. The top window also receives
 * keys typed into Flutter UI. Flutter's capture listener prevents the keys it handles,
 * but not text editing, which it leaves to the browser.
 */
function isForHostApp(e: KeyboardEvent): boolean {
  if (e.defaultPrevented || e.ctrlKey || e.altKey || e.metaKey) return true;
  const target = e.composedPath()[0] as HTMLElement | undefined;
  // Buttons keep Space for activation. tagName is lower case in XHTML book frames.
  return !!target && (
    target.isContentEditable ||
    ['INPUT', 'TEXTAREA', 'SELECT', 'BUTTON'].includes(target.tagName?.toUpperCase())
  );
}

export default class Peripherals {
  private targets: EventTarget[] = [];
  private readonly callbacks: PCallbacks;

  constructor(callbacks: PCallbacks) {
    this.onkeydown = this.onkeydown.bind(this);
    this.callbacks = callbacks;
  }

  destroy() {
    this.targets.forEach((t) => this.unobserve(t));
  }

  /**
   * Listens on the top window, which outlives the navigator, until the navigator is
   * destroyed. Call before handing the navigator to the reader: a superseded open
   * destroys it straight away.
   */
  attachTo(nav: { destroy(): Promise<void> }) {
    this.observe(window);
    const destroyNav = nav.destroy.bind(nav);
    nav.destroy = async () => {
      this.destroy();
      await destroyNav();
    };
  }

  unobserve(item: EventTarget) {
    if (!item) return;
    item.removeEventListener('keydown', this.onkeydown as EventListener, false);
    this.targets = this.targets.filter((t) => t !== item);
  }

  observe(item: EventTarget) {
    if (!item) return;
    if (this.targets.includes(item)) return;
    item.addEventListener('keydown', this.onkeydown as EventListener, false);
    this.targets.push(item);
  }

  // Space is handled on keydown, like the arrows, so a Space that Flutter already used
  // to activate a focused button arrives here prevented. A held Space turns one page.
  onkeydown(e: KeyboardEvent) {
    if (isForHostApp(e)) return;
    if (e.code === 'Space') {
      if (!e.repeat) this.callbacks.goProgression(e.shiftKey);
      e.preventDefault();
      return;
    }
    const direction = directions[e.code];
    if (direction) {
      this.callbacks.moveTo(direction);
      e.preventDefault();
    }
  }
}
