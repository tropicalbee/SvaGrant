import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";

import { Actions } from "./actions";
import { Field } from "./field";
import { PasswordField } from "./password-field";

const buttons = (html: string) => html.match(/<button[^>]*>[^<]*/g) ?? [];

test("the no answer comes first, whatever the order of the props", () => {
  const html = renderToStaticMarkup(
    <Actions yes={{ label: "Yes, book it" }} no={{ label: "No" }} />,
  );
  expect(html.indexOf(">No<")).toBeLessThan(html.indexOf(">Yes, book it<"));
});

test("after an answer neither button can send again", () => {
  const [no, yes] = buttons(
    renderToStaticMarkup(
      <Actions
        no={{ label: "No" }}
        yes={{ label: "Yes", type: "submit" }}
        sending="yes"
      />,
    ),
  );
  expect(no).toContain('disabled=""');
  expect(yes).toContain('aria-disabled="true"');
  expect(yes).toContain("Sending your answer");
  expect(yes).not.toContain('type="submit"');
});

test("an error sits between label and field, and describes it", () => {
  const html = renderToStaticMarkup(
    <Field label="Day" error="Choose another time.">
      {(control) => <input {...control} />}
    </Field>,
  );
  expect(html.indexOf("</label>")).toBeLessThan(html.indexOf("Choose"));
  expect(html.indexOf("Choose")).toBeLessThan(html.indexOf("<input"));
  expect(html).toContain('aria-invalid="true"');
  const id = /<p id="([^"]+)"/.exec(html)![1];
  expect(html).toContain(`aria-describedby="${id}"`);
});

test("only a practice copy shows a password", () => {
  const real = renderToStaticMarkup(<PasswordField label="Password" />);
  expect(real).not.toContain("practice password");
  const guest = renderToStaticMarkup(
    <PasswordField label="Password" practice="maple-river-42" />,
  );
  expect(guest).toContain("maple-river-42");
});
