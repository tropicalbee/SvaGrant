// @vitest-environment node
import { isValidElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, test, vi } from "vitest";

const state = vi.hoisted(() => ({ shown: false }));
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useState: () => [state.shown, (next: boolean) => (state.shown = next)],
}));

const { PasswordInput } = await import("./password-field");

const html = () => renderToStaticMarkup(<PasswordInput />);

type Props = { children?: ReactNode; onClick?: () => void };

function press(node: ReactNode): boolean {
  if (Array.isArray(node)) return node.some((n: ReactNode) => press(n));
  if (!isValidElement<Props>(node)) return false;
  if (node.type !== "button") return press(node.props.children);
  node.props.onClick!();
  return true;
}

beforeEach(() => {
  state.shown = false;
});

test("a password is hidden until the eye is pressed, and hides again", () => {
  expect(html()).toContain('type="password"');
  expect(html()).toContain('aria-label="Show password"');
  expect(press(PasswordInput({}))).toBe(true);
  expect(html()).toContain('type="text"');
  expect(html()).toContain('aria-label="Hide password"');
  expect(press(PasswordInput({}))).toBe(true);
  expect(html()).toContain('type="password"');
});

test("the eye does not send the form, and a shown password is not spell-checked", () => {
  state.shown = true;
  expect(html()).toMatch(/<button type="button"/);
  expect(html()).toContain('spellCheck="false"');
});
