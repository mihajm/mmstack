import { provideLocationMocks } from '@angular/common/testing';
import { Component, CUSTOM_ELEMENTS_SCHEMA } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter, RouterLink } from '@angular/router';

// Tripwire: fails when Angular changes RouterLink's inputs/members so mmLink can be kept in sync.
// On failure, reconcile FORWARDED_INPUTS below with Link's hostDirectives in link.ts.

type Equals<X, Y> =
  (<T>() => T extends X ? 1 : 2) extends <T>() => T extends Y ? 1 : 2
    ? true
    : false;
type Expect<T extends true> = T;

type OnClickSig = (
  button: number,
  ctrlKey: boolean,
  shiftKey: boolean,
  altKey: boolean,
  metaKey: boolean,
) => boolean;
type _onClickUnchanged = Expect<Equals<RouterLink['onClick'], OnClickSig>>;

type _urlTreeStillExists = Expect<
  'urlTree' extends keyof RouterLink ? true : false
>;

type _ngOnChangesStillExists = Expect<
  'ngOnChanges' extends keyof RouterLink ? true : false
>;

type ForwardedInputName =
  | 'routerLink'
  | 'target'
  | 'queryParams'
  | 'fragment'
  | 'queryParamsHandling'
  | 'preserveFragment'
  | 'state'
  | 'info'
  | 'relativeTo'
  | 'skipLocationChange'
  | 'replaceUrl'
  | 'browserUrl';
type _allForwardedAreRealMembers = Expect<
  ForwardedInputName extends keyof RouterLink ? true : false
>;

// RouterLink inputs forwarded by Link's hostDirectives. KEEP IN SYNC with link.ts.
const FORWARDED_INPUTS = [
  'target',
  'queryParamsHandling',
  'preserveFragment',
  'state',
  'info',
  'relativeTo',
  'skipLocationChange',
  'replaceUrl',
  'browserUrl',
] as const;

// RouterLink inputs Link owns and writes itself in ngOnChanges (inline ?query#fragment parsing).
const OWNED_INPUTS = ['routerLink', 'queryParams', 'fragment'] as const;

// RouterLink inputs newer than the lowest Angular this package supports. Forwarding one makes
// every mmLink throw NG0311 in dev mode on a version without it, so each waits here until the
// peer range starts at the version named.
const HELD_INPUTS = ['scroll' /* 22.3 */] as const;

/** Reads the public input names off a compiled directive/component definition. */
function readDirectiveInputs(type: unknown): string[] {
  const def = (type as { ɵdir?: { inputs?: Record<string, unknown> } }).ɵdir;
  const inputs = def?.inputs ?? {};
  return Object.entries(inputs).map(([classProp, meta]) => {
    if (typeof meta === 'string') return meta;
    if (Array.isArray(meta)) return (meta[0] as string) ?? classProp;
    if (meta && typeof meta === 'object' && 'publicName' in meta)
      return (meta as { publicName: string }).publicName;
    return classProp;
  });
}

describe('mmLink ↔ RouterLink parity', () => {
  const routerLinkInputs = readDirectiveInputs(RouterLink);

  it('reads RouterLink inputs from its compiled definition', () => {
    expect(routerLinkInputs.length).toBeGreaterThan(0);
  });

  it('forwards EVERY RouterLink input (catches Angular additions)', () => {
    const forwarded = new Set<string>([
      ...FORWARDED_INPUTS,
      ...OWNED_INPUTS,
      ...HELD_INPUTS,
    ]);
    const notForwarded = routerLinkInputs.filter((i) => !forwarded.has(i));

    expect(
      notForwarded,
      `RouterLink gained input(s) not forwarded by mmLink: [${notForwarded.join(
        ', ',
      )}]. Add them to Link's hostDirectives in link.ts and to FORWARDED_INPUTS here.`,
    ).toEqual([]);
  });

  it('does not forward inputs RouterLink no longer has (catches removals/renames)', () => {
    const actual = new Set(routerLinkInputs);
    const stale = [...FORWARDED_INPUTS, ...OWNED_INPUTS].filter(
      (i) => !actual.has(i),
    );

    expect(
      stale,
      `mmLink forwards input(s) RouterLink no longer declares: [${stale.join(
        ', ',
      )}]. Remove them from link.ts and FORWARDED_INPUTS.`,
    ).toEqual([]);
  });

  it('RouterLink exposes no outputs to forward (assumption mmLink relies on)', () => {
    const def = (RouterLink as unknown as { ɵdir?: { outputs?: object } }).ɵdir;
    expect(Object.keys(def?.outputs ?? {})).toEqual([]);
  });
});

// Pins RouterLink's anchor detection via href reflection; on change, reconcile isAnchorLikeHost in link.ts.
class ParityHrefEl extends HTMLElement {
  static readonly observedAttributes = ['href'];
}
class ParityPlainEl extends HTMLElement {}
if (!customElements.get('parity-href-el'))
  customElements.define('parity-href-el', ParityHrefEl);
if (!customElements.get('parity-plain-el'))
  customElements.define('parity-plain-el', ParityPlainEl);

@Component({
  template: `
    <a routerLink="/x" class="anchor">a</a>
    <parity-href-el routerLink="/x" class="href-el">h</parity-href-el>
    <parity-plain-el routerLink="/x" class="plain-el">p</parity-plain-el>
  `,
  imports: [RouterLink],
  schemas: [CUSTOM_ELEMENTS_SCHEMA],
})
class RouterLinkHosts {}

describe('RouterLink anchor detection (behavioral tripwire)', () => {
  function hrefPresent(selector: string): boolean {
    TestBed.configureTestingModule({
      providers: [provideRouter([]), provideLocationMocks()],
    });
    const fixture = TestBed.createComponent(RouterLinkHosts);
    fixture.detectChanges();
    const el = (fixture.nativeElement as HTMLElement).querySelector(selector);
    return el?.hasAttribute('href') ?? false;
  }

  it('reflects href on <a> (anchor)', () => {
    expect(hrefPresent('.anchor')).toBe(true);
  });

  it('reflects href on a custom element that observes href (Angular 22 widened anchor detection)', () => {
    expect(hrefPresent('.href-el')).toBe(true);
  });

  it('does NOT reflect href on a custom element that does not observe href', () => {
    expect(hrefPresent('.plain-el')).toBe(false);
  });
});
