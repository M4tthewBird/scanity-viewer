import type { ViewerHandle } from '../src/index';

// A short viewer: an embed in a page on a phone (scanity.cz shows it in a ~360x450 frame), or a small window.
// There the scene comes first: nothing opens over it by itself (the quick-start guide, the controls panel, the
// joystick wait for the visitor), and what does open is compact (theme.scss, the max-height rules). A phone or
// a desktop with the viewer on its own page is tall enough and keeps upstream's behaviour.
const COMPACT_BELOW = 560;

const isCompact = () => window.innerHeight < COMPACT_BELOW;

// The controls panel opens by itself once the scene has loaded, as remembered from the visitor's last choice.
// In a short viewer it starts quiet instead (scn-quietStart hides it, theme.scss), without touching that
// remembered choice; the visitor's first press of the controls button brings it up as if it had been open.
const initCompact = (_viewer: ViewerHandle, root: HTMLElement | null) => {
    if (!root || !isCompact()) return () => {};
    root.classList.add('scn-quietStart');

    const button = root.querySelector<HTMLButtonElement>('.sse-controlsButton');
    const hint = root.querySelector<HTMLElement>('.sse-controlsHint');
    const wake = (event: Event) => {
        if (!root.classList.contains('scn-quietStart')) return;
        root.classList.remove('scn-quietStart');
        // the panel was open upstream, only hidden here: showing it is the press's whole effect (upstream would
        // otherwise toggle it closed)
        if (hint && !hint.classList.contains('sse-hidden')) event.stopImmediatePropagation();
    };
    button?.addEventListener('click', wake, { capture: true });
    // H on a keyboard opens it upstream's way; the quiet start ends there too
    const onKey = (event: KeyboardEvent) => {
        if (event.key === 'h' || event.key === 'H') root.classList.remove('scn-quietStart');
    };
    document.addEventListener('keydown', onKey);

    return () => {
        button?.removeEventListener('click', wake, { capture: true });
        document.removeEventListener('keydown', onKey);
    };
};

export { COMPACT_BELOW, initCompact, isCompact };
