import { test as base, expect, type BrowserContext } from "@playwright/test";

async function finishRoutes(context: BrowserContext) {
  // Request mocks may still be reading route.fetch() responses after the last
  // assertion. Finish them before closing their request context.
  await Promise.all(context.pages().map(page => page.unrouteAll({ behavior: "wait" })));
  await context.unrouteAll({ behavior: "wait" });
}

export async function closeContext(context: BrowserContext) {
  await finishRoutes(context);
  await context.close();
}

export const test = base.extend({
  context: async ({ context }, use) => {
    await use(context);
    await finishRoutes(context);
  },
});
export { expect };
