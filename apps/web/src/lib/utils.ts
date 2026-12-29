import { createCn } from "cn/config";

// Without this, cn() reads text-body as a colour and drops it next to
// text-muted-foreground. The names are the size tokens of index.css.
export const cn = createCn({
  extend: {
    theme: {
      text: ["frame", "body", "head", "title", "code", "hero", "section"],
    },
  },
});
