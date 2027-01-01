// Web: the storefront, in TypeScript. Only a card's owner sees its prompts here, so the same card
// reads differently for Sam than for anyone else.
import { ago, branch, commit, day, edit, fails, merge, pr, push, read, run, step, type Story } from "../story";

export const WEB: Story[] = [
  // -- planned ---------------------------------------------------------------------------------------
  {
    id: "delivery-estimates",
    plan: {
      by: "grace", at: day(5, "10:30"), team: "WEB", owner: "ingrid", priority: "P1", due: 3, repo: "storefront",
      title: "Show delivery estimates on the product page",
      description: "The most common question to support is when something will arrive. Show a date range under the price, based on the customer's postcode when we know it.",
      criteria: ["A range such as 12 to 14 May, never a single day", "A general estimate when the postcode is not known", "Nothing is shown when the item is out of stock"],
    },
  },
  { id: "home-carousel", plan: { by: "grace", at: day(5, "10:42"), team: "WEB", priority: "P3", title: "Replace the carousel on the home page", description: "Almost nobody gets past the first slide. Try a grid of four." } },
  {
    id: "size-guide",
    plan: {
      by: "ingrid", at: day(2, "16:10"), team: "WEB", owner: "sam", priority: "P2", due: 12, repo: "storefront",
      title: "Add a size guide to clothing pages",
      description: "A third of clothing returns say wrong size.",
      criteria: ["Opens without leaving the page", "Shows centimetres and inches", "Only on products that have sizes"],
    },
  },

  // -- in progress -----------------------------------------------------------------------------------
  {
    // Reached Completed, then a later edit took the evidence away: automation moved it back.
    id: "checkout-button",
    sessions: [
      {
        by: "sam", agent: "claude", repo: "storefront", branch: "checkout-button-stuck", at: day(2, "11:05"),
        turns: [
          {
            prompt: "If you change your address at checkout the Pay button stays greyed out until you reload the page. Fix it please.",
            digging: 4,
            steps: [
              step("Looking at what disables the button.", read("src/app/checkout/page.tsx"), read("src/cart/store.ts")),
              step("The shipping quote is cleared when the address changes, and nothing asks for a new one.", edit("src/app/checkout/page.tsx"), edit("tests/checkout.test.tsx")),
              step("", run("pnpm test", " Test Files  38 passed (38)\n      Tests  261 passed (261)\n   Duration  21.14s")),
              step("", commit("Fetch a new shipping quote when the address changes", 2)),
              step("", push(), pr(1214, "Fetch a new shipping quote when the address changes")),
            ],
            reply: "Changing the address now fetches a new shipping quote, and the button comes back once it arrives. All tests pass and pull request 1214 is open.",
            summary: { title: "Fix the stuck checkout button", description: "The Pay button stayed disabled after an address change because the shipping quote was cleared and never fetched again. A change of address now asks for a new quote. All tests pass and pull request 1214 is open.", keywords: ["checkout", "address", "shipping quote"] },
          },
          {
            after: 95,
            prompt: "Ingrid's review: on a slow connection you can press Pay with the old price before the new quote lands. Keep the button disabled while it loads and say why.",
            steps: [
              step("So the button needs three states, not two.", edit("src/app/checkout/page.tsx"), edit("src/components/Button.tsx")),
              step("", fails("pnpm vitest run tests/checkout.test.tsx", " FAIL  tests/checkout.test.tsx > shows why the button is disabled\nAssertionError: expected 'Pay now' to be 'Updating delivery price…'\n Tests  1 failed | 11 passed (12)")),
            ],
            reply: "The button now stays disabled while the quote loads. The label does not change yet: the button component ignores the text when it is disabled, which affects every button on the site. I'd like your view before I change that.",
            summary: { title: "Fix the stuck checkout button", description: "The Pay button now fetches a new shipping quote after an address change and stays disabled while it loads, so nobody can pay an old price. Review asked for a label that says why it is disabled; that test fails, as the shared button ignores its text when disabled. Pull request 1214 is open.", keywords: ["checkout", "address", "shipping quote", "button label"] },
          },
        ],
      },
    ],
  },
  {
    // The expensive one: three sessions, a lot of reading, subagents.
    id: "product-page-speed",
    sessions: [
      {
        by: "ingrid", agent: "claude", repo: "storefront", branch: "shop-142-product-page-speed", at: day(8, "09:20"),
        turns: [
          {
            prompt: "The product page takes over 4 seconds to become usable on a mid-range phone. Work out what is slow and give me a list ordered by how much each would save.",
            digging: 22,
            steps: [
              step("Building it first, to see what is sent to the browser.", run("pnpm build && pnpm analyze --route '/product/[slug]'", "Route /product/[slug]   412 kB first load\n  reviews-widget  138 kB\n  image-zoom       61 kB\n  date-fns         44 kB")),
              step("", read("src/app/product/[slug]/page.tsx"), read("src/components/ProductCard.tsx"), read("src/lib/api.ts")),
            ],
            subagent: { ask: "For each request the product page makes, say whether it blocks rendering. Research only.", finds: [run("rg -n 'await ' 'src/app/product/[slug]/page.tsx'", "18:  const product = await getProduct(slug)\n19:  const stock = await getStock(product.id)\n20:  const reviews = await getReviews(product.id)\n21:  const related = await getRelated(product.id)")], report: "Four requests, each waiting for the one before. Only the first needs to block." },
            reply: "In order of what each saves:\n1. Four requests run one after another before anything is shown. Running them together saves about 1.4 s.\n2. The reviews widget is a third of the code and sits below the fold. Loading it on scroll saves about 0.9 s.\n3. Product photos are sent at full size. Resizing saves about 0.6 s.\n4. Image zoom loads for everyone and is used by few. About 0.3 s.",
            summary: { title: "Find what slows the product page", description: "The product page takes over four seconds to become usable on a mid-range phone. The causes, largest first: four requests made one after another, a large reviews widget, full-size photos, and image zoom loaded for everyone. Nothing has been changed yet.", keywords: ["product page", "performance", "reviews widget", "images"] },
          },
          {
            after: 18,
            prompt: "Great list. Do 1 and 2.",
            digging: 9,
            steps: [
              step("", edit("src/app/product/[slug]/page.tsx"), edit("src/components/Reviews.tsx")),
              step("", run("pnpm test", " Test Files  38 passed (38)\n      Tests  258 passed (258)\n   Duration  20.87s")),
              step("", commit("SHOP-142 Load product data together and reviews on scroll", 3)),
            ],
            reply: "Both are done and the tests pass. On the same phone profile the page is usable in 2.1 s, down from 4.3 s.",
            summary: { title: "Speed up the product page", description: "Product requests now run together and the reviews widget loads on scroll, which takes the page from 4.3 to 2.1 seconds on a mid-range phone. Tests pass and the work is committed. Resizing photos and loading image zoom on demand are still to do.", keywords: ["product page", "performance", "reviews widget"] },
          },
        ],
      },
      {
        by: "ingrid", agent: "claude", repo: "storefront", branch: "shop-142-product-page-speed", at: day(4, "13:30"),
        turns: [
          {
            prompt: "Now the photos. Serve the right size for the screen, in a modern format, and don't let the layout jump while they load.",
            digging: 16,
            steps: [
              step("The layout jumps because the images have no dimensions until they arrive.", read("src/components/ProductCard.tsx"), run("rg -n '<img' src | wc -l", "23")),
              step("Twenty-three places use a plain image tag. One component for all of them is safer than 23 edits that can drift.", edit("src/components/Photo.tsx"), edit("src/components/ProductCard.tsx"), edit("src/app/product/[slug]/page.tsx")),
              step("", edit("src/components/CartLine.tsx"), edit("src/search/ResultCard.tsx")),
              step("", fails("pnpm test", " FAIL  tests/search.test.tsx > shows a placeholder when a product has no photo\n Tests  1 failed | 262 passed (263)")),
              step("The old code quietly showed nothing for a missing photo. The component needs to handle that.", edit("src/components/Photo.tsx"), run("pnpm test", " Test Files  39 passed (39)\n      Tests  263 passed (263)\n   Duration  21.02s")),
              step("", commit("SHOP-142 Serve photos at the size they are shown", 7)),
            ],
            reply: "Photos are served at the size they are shown, in AVIF or WebP where the browser takes them, and the space is reserved so nothing jumps. The page is usable in 1.6 s on the same profile.",
            summary: { title: "Speed up the product page", description: "The page is usable in 1.6 seconds on a mid-range phone, down from 4.3. Requests run together, reviews load on scroll, and photos are served at the size shown with their space reserved so nothing jumps. Tests pass. Loading image zoom on demand is the last item.", keywords: ["product page", "performance", "images", "layout shift"] },
          },
        ],
      },
      {
        by: "ingrid", agent: "claude", repo: "storefront", branch: "shop-142-product-page-speed", at: ago(190),
        turns: [
          {
            prompt: "Last one: only load image zoom when someone taps a photo. Keep it working with the keyboard.",
            digging: 7,
            steps: [
              step("", read("src/components/ImageZoom.tsx"), read("src/components/Photo.tsx")),
              step("", edit("src/components/ImageZoom.tsx"), edit("src/components/Photo.tsx")),
              step("", run("pnpm vitest run tests/photo.test.tsx", " ✓ tests/photo.test.tsx (9 tests)\n Test Files  1 passed (1)\n      Tests  9 passed (9)")),
            ],
            reply: "Zoom now loads on the first tap or when a photo is opened with Enter. The photo tests pass; I have not run the full suite. One question: should it also load when the pointer rests on a photo, so it feels instant on a laptop?",
            summary: { title: "Speed up the product page", description: "The page is usable in 1.6 seconds on a mid-range phone, down from 4.3. Requests run together, reviews load on scroll, photos are sized to the screen, and image zoom now loads on first use, by tap or keyboard. The photo tests pass; the full suite has not been run since the last change.", keywords: ["product page", "performance", "image zoom", "images"] },
          },
        ],
      },
    ],
  },
  {
    // Cursor, captured through hooks, then Dana in Claude Code: two people, two agents, one card.
    id: "gift-cards",
    plan: {
      by: "grace", at: day(11, "14:00"), team: "WEB", owner: "sam", priority: "P1", due: 6, repo: "storefront",
      title: "Let customers pay with a gift card",
      description: "Needed before the holiday campaign. A gift card can cover all or part of an order.",
      criteria: ["A card can cover part of an order, with the rest on a bank card", "The remaining balance is shown before paying", "An expired or empty card says so", "Refunds go back to the gift card first"],
    },
    sessions: [
      {
        by: "sam", agent: "cursor", repo: "storefront", branch: "gift-cards", at: day(6, "10:15"),
        turns: [
          {
            prompt: "{key:gift-cards} let's do the checkout side. Add a field for the gift card code, look up its balance and show what is left to pay.",
            steps: [
              step("", edit("src/app/checkout/GiftCard.tsx"), edit("src/lib/giftCards.ts"), edit("src/app/checkout/page.tsx")),
              step("", edit("tests/gift-card.test.tsx"), run("pnpm vitest run tests/gift-card.test.tsx", " ✓ tests/gift-card.test.tsx (8 tests)\n Test Files  1 passed (1)\n      Tests  8 passed (8)")),
              step("", commit("Add a gift card field to checkout", 4)),
            ],
            reply: "Checkout has a gift card field that shows the balance and what is left to pay, with messages for expired and empty cards.",
            summary: { title: "Add gift cards to checkout", description: "Checkout takes a gift card code, shows its balance and the amount left to pay, and explains when a card is expired or empty. Its tests pass and it is committed. Paying the rest by bank card and refunding to the gift card are still to do.", keywords: ["gift cards", "checkout"] },
            then: [{ by: "sam", do: "tick", criterion: 1, after: 5 }, { by: "sam", do: "tick", criterion: 2, after: 5 }],
          },
        ],
      },
      {
        by: "dana", agent: "claude", repo: "storefront", branch: "gift-cards", at: day(2, "14:20"),
        turns: [
          {
            prompt: "Helping Sam with {key:gift-cards}: split the payment when the gift card does not cover everything. Take the gift card part first and give it back if the bank card is declined.",
            digging: 6,
            steps: [
              step("", read("src/app/checkout/page.tsx"), read("src/lib/giftCards.ts")),
              step("", edit("src/lib/payment.ts"), edit("src/lib/giftCards.ts"), edit("tests/payment.test.ts")),
              step("", run("pnpm vitest run tests/payment.test.ts tests/gift-card.test.tsx", " Test Files  2 passed (2)\n      Tests  21 passed (21)")),
              step("", commit("Split payment between a gift card and a bank card", 3)),
            ],
            reply: "An order can be split between a gift card and a bank card. If the bank card is declined, the gift card balance is restored before the customer sees the error. Refunds are the last piece.",
            summary: { title: "Add gift cards to checkout", description: "Customers can pay for all or part of an order with a gift card and the rest by bank card. If the bank card is declined the gift card balance is restored. The tests for both pass. Refunding to the gift card first is the only criterion left.", keywords: ["gift cards", "checkout", "split payment"] },
            then: [{ by: "dana", do: "tick", criterion: 0, after: 7 }],
          },
        ],
      },
    ],
  },
  {
    // Tested by the evidence, but Sam knows better: moved back by hand, and locked there.
    id: "guest-cart",
    sessions: [
      {
        by: "sam", agent: "claude", repo: "storefront", branch: "keep-guest-cart", at: day(3, "13:45"),
        turns: [
          {
            prompt: "When a guest signs in their cart is replaced by the one saved on their account. Merge them instead.",
            digging: 3,
            steps: [
              step("", read("src/cart/store.ts"), read("src/lib/api.ts")),
              step("", edit("src/cart/merge.ts"), edit("src/cart/store.ts"), edit("tests/cart.test.ts")),
              step("", run("pnpm test", " Test Files  38 passed (38)\n      Tests  262 passed (262)\n   Duration  21.33s")),
            ],
            reply: "Signing in now merges the two carts. When the same item is in both, the larger quantity is kept. All tests pass.",
            summary: { title: "Merge the guest cart on sign-in", description: "Signing in used to replace a guest's cart with the saved one. The two are now merged, keeping the larger quantity when an item is in both. All tests pass; it is not committed yet.", keywords: ["cart", "guest", "sign-in"] },
            then: [
              { by: "sam", do: "move", to: "in_progress", after: 32 },
              { by: "sam", do: "edit", after: 34, description: "Merging works, but items that sold out since the saved cart was made come back too. Checking with Grace whether to drop them or show them greyed out before this goes any further." },
            ],
          },
        ],
      },
    ],
  },
  {
    // Ingrid's own experiment: private, so the rest of the team does not see it.
    id: "category-experiment",
    sessions: [
      {
        by: "ingrid", agent: "codex", repo: "storefront", at: day(4, "17:10"),
        turns: [
          {
            prompt: "Just trying something out: render the category page on the server and see how much JavaScript we can drop.",
            digging: 3,
            steps: [
              step("", branch("try-server-category"), read("src/search/results.ts")),
              step("", edit("src/app/category/[slug]/page.tsx"), edit("src/components/Filters.tsx")),
              step("", run("pnpm build", "Route /category/[slug]   96 kB first load (was 231 kB)")),
            ],
            reply: "The category page drops from 231 kB to 96 kB of JavaScript. Filters still need some in the browser. Sorting is broken in this version, as it relied on state that is gone.",
            summary: { title: "Try rendering the category page on the server", description: "An experiment to cut JavaScript on the category page. Rendering it on the server takes it from 231 kB to 96 kB. Filters still run in the browser and sorting is broken, so this is not ready to share.", keywords: ["category page", "server rendering", "bundle size"] },
            then: [{ by: "ingrid", do: "make_private", after: 3 }],
          },
        ],
      },
    ],
  },

  // -- tested ----------------------------------------------------------------------------------------
  {
    id: "cookie-banner",
    sessions: [
      {
        by: "sam", agent: "codex", repo: "storefront", at: day(1, "13:20"),
        turns: [
          {
            prompt: "You can't reach the buttons on the cookie banner with the keyboard. Make it work with Tab, Enter and Escape and move focus to it when it opens.",
            digging: 2,
            steps: [
              step("", branch("cookie-banner-keyboard"), read("src/components/CookieBanner.tsx")),
              step("", edit("src/components/CookieBanner.tsx"), edit("tests/cookie-banner.test.tsx")),
              step("", run("pnpm test", " Test Files  39 passed (39)\n      Tests  266 passed (266)\n   Duration  21.71s")),
            ],
            reply: "The banner takes focus when it opens, Tab stays inside it, Enter presses the focused button, and Escape declines optional cookies. All tests pass.",
            summary: { title: "Make the cookie banner work by keyboard", description: "The cookie banner's buttons could not be reached without a mouse. It now takes focus when it opens, keeps Tab inside, and treats Escape as declining optional cookies. All tests pass; it is ready to commit.", keywords: ["accessibility", "cookie banner", "keyboard"] },
          },
        ],
      },
    ],
  },
  {
    id: "search-groups",
    sessions: [
      {
        by: "ingrid", agent: "cursor", repo: "storefront", branch: "group-search-results", at: day(3, "10:25"),
        turns: [
          {
            prompt: "Group the search results by category, with the category that has the most matches first. Show four per group and a link to see the rest.",
            steps: [
              step("", edit("src/search/results.ts"), edit("src/search/ResultGroup.tsx")),
              step("", fails("pnpm test", " FAIL  tests/search.test.tsx > keeps the best match first\n Tests  1 failed | 263 passed (264)")),
              step("", edit("src/search/results.ts"), run("pnpm test", " Test Files  39 passed (39)\n      Tests  264 passed (264)\n   Duration  20.95s")),
            ],
            reply: "Results are grouped by category, four to a group, with a link to the rest. An exact product name still comes first, above the groups.",
            summary: { title: "Group search results by category", description: "Search results are grouped by category with the best-matching category first, four to a group and a link to see the rest. An exact product name stays above the groups. All tests pass; it is waiting for a design check.", keywords: ["search", "categories"] },
          },
        ],
      },
    ],
  },

  // -- completed -------------------------------------------------------------------------------------
  {
    id: "coupon-stacking",
    sessions: [
      {
        by: "sam", agent: "claude", repo: "storefront", branch: "shop-131-coupon-stacking", at: day(5, "09:45"),
        turns: [
          {
            prompt: "People are using a coupon on items already in the sale and getting 60% off. Coupons should only apply to full price items.",
            digging: 3,
            steps: [
              step("", read("src/cart/total.ts"), read("src/lib/money.ts")),
              step("", edit("src/cart/total.ts"), edit("tests/cart.test.ts")),
              step("", run("pnpm test", " Test Files  38 passed (38)\n      Tests  260 passed (260)\n   Duration  20.99s")),
              step("", commit("SHOP-131 Apply coupons to full price items only", 2)),
              step("", push(), pr(1207, "Apply coupons to full price items only")),
            ],
            reply: "Coupons skip sale items, and the cart says which items a coupon applied to. All tests pass and pull request 1207 is open.",
            summary: { title: "Stop coupons stacking on sale items", description: "A coupon could be added on top of a sale price. Coupons now apply to full price items only, and the cart shows which items were discounted. All tests pass and pull request 1207 is open for review.", keywords: ["coupons", "sale", "cart total"] },
          },
        ],
      },
    ],
  },
  {
    // Straight to main, with nothing to test: Completed, flagged Untested.
    id: "returns-copy",
    sessions: [
      {
        by: "sam", agent: "claude", repo: "storefront", at: day(7, "16:40"),
        turns: [
          {
            prompt: "Update the returns page: it's 30 days now, not 14, and we no longer charge for the label. Just push it to main.",
            steps: [
              step("", run("rg -n '14 days|label fee' src", "src/app/returns/page.tsx:22: You have 14 days to return an item.\nsrc/app/returns/page.tsx:31: A label fee of $4 is taken from your refund.")),
              step("", edit("src/app/returns/page.tsx")),
              step("", commit("Returns: 30 days, free label", 1), push()),
            ],
            reply: "The returns page says 30 days and a free label, and the change is on main. The order confirmation email still says 14 days; do you want me to change that too?",
            summary: { title: "Update the returns policy text", description: "The returns page now says 30 days with a free label, in place of 14 days and a fee. Pushed straight to main without a test run. The order confirmation email still mentions 14 days.", keywords: ["returns", "copy"] },
          },
        ],
      },
    ],
  },
  {
    id: "translated-emails",
    sessions: [
      {
        by: "dana", agent: "opencode", repo: "storefront", at: day(8, "15:00"),
        turns: [
          {
            prompt: "Order emails are only in English. Send them in the language the customer shopped in, starting with French and German. The translations are in docs/translations.",
            digging: 4,
            steps: [
              step("", branch("translated-order-emails"), read("src/emails/order.tsx"), read("docs/translations/order.md")),
              step("", edit("src/emails/order.tsx"), edit("src/emails/strings/fr.ts"), edit("src/emails/strings/de.ts"), edit("tests/emails.test.tsx")),
              step("", run("pnpm test", " Test Files  39 passed (39)\n      Tests  259 passed (259)\n   Duration  20.44s")),
              step("", commit("Send order emails in French and German", 5)),
              step("", push(), pr(1198, "Send order emails in French and German")),
            ],
            reply: "Order emails go out in French or German when the customer shopped in that language, and in English otherwise. Dates and prices follow the language too. Pull request 1198 is open.",
            summary: { title: "Send order emails in French and German", description: "Order emails now follow the language the customer shopped in, for French and German, with English as the fallback. Dates and prices are formatted to match. All tests pass and pull request 1198 is open.", keywords: ["email", "translations", "French", "German"] },
          },
        ],
      },
    ],
  },

  // -- deployed --------------------------------------------------------------------------------------
  {
    id: "mini-cart-total",
    sessions: [
      {
        by: "ingrid", agent: "claude", repo: "storefront", branch: "shop-118-mini-cart-total", at: day(4, "11:30"),
        turns: [
          {
            prompt: "The little cart in the header shows a different total from the cart page when there's a discount. Same number in both places please, then ship it.",
            digging: 3,
            steps: [
              step("", run("rg -n 'total' src/components/MiniCart.tsx src/cart/total.ts", "src/components/MiniCart.tsx:19:  const total = lines.reduce((sum, l) => sum + l.price * l.quantity, 0)\nsrc/cart/total.ts:12:export function cartTotal(cart) {")),
              step("The header adds the lines up itself and forgets the discount.", edit("src/components/MiniCart.tsx"), edit("tests/cart.test.ts")),
              step("", run("pnpm test", " Test Files  38 passed (38)\n      Tests  261 passed (261)\n   Duration  21.20s")),
              step("", commit("SHOP-118 Use the cart's own total in the header", 2), push()),
              step("", pr(1209, "Use the cart's own total in the header"), merge(1209, "Use the cart's own total in the header")),
              step("", run("pnpm deploy:prod", "Uploading build…\nDeployed storefront to production (38s)")),
            ],
            reply: "Both places now use the same calculation, so they cannot disagree again. It is live.",
            summary: { title: "Fix the total in the header cart", description: "The header cart added up its own total and left out discounts. It now uses the same calculation as the cart page. All tests pass; merged in pull request 1209 and live in production.", keywords: ["cart", "total", "discount"] },
          },
        ],
      },
    ],
  },
  {
    id: "skip-link",
    sessions: [
      {
        by: "sam", agent: "claude", repo: "storefront", at: day(14, "10:10"),
        turns: [
          {
            prompt: "From the accessibility audit: add a link that skips to the main content, and fix the pages where headings jump from h1 to h3.",
            digging: 5,
            steps: [
              step("", branch("audit-headings"), run("rg -ln '<h3' src/app", "src/app/about/page.tsx\nsrc/app/returns/page.tsx\nsrc/app/account/page.tsx")),
              step("", edit("src/app/layout.tsx"), edit("src/app/about/page.tsx"), edit("src/app/returns/page.tsx"), edit("src/app/account/page.tsx")),
              step("", run("pnpm test", " Test Files  37 passed (37)\n      Tests  251 passed (251)\n   Duration  20.02s")),
              step("", commit("Add a skip link and fix heading order", 4), push()),
              step("", pr(1176, "Add a skip link and fix heading order"), merge(1176, "Add a skip link and fix heading order")),
              step("", run("pnpm deploy:prod", "Uploading build…\nDeployed storefront to production (41s)")),
            ],
            reply: "Every page starts with a link to its main content, and headings no longer skip a level on the three pages the audit named. It is live.",
            summary: { title: "Add a skip link and fix heading order", description: "From the accessibility audit: every page now opens with a link to its main content, and three pages no longer skip a heading level. Tests pass; merged in pull request 1176 and live in production.", keywords: ["accessibility", "headings", "skip link"] },
          },
        ],
      },
    ],
  },
  {
    id: "holiday-banner",
    sessions: [
      {
        by: "sam", agent: "claude", repo: "storefront", at: day(10, "08:55"),
        turns: [
          {
            prompt: "turn off the free shipping banner, the promo ended last night",
            steps: [step("", edit("src/config/banner.ts")), step("", commit("Turn off the free shipping banner", 1), push()), step("", run("pnpm deploy:prod", "Uploading build…\nDeployed storefront to production (36s)"))],
            reply: "The banner is off in production.",
            summary: { title: "Turn off the free shipping banner", description: "The free shipping promotion ended, so its banner is switched off. Pushed to main and live in production; the tests were not run for this change.", keywords: ["banner", "promotion"] },
          },
        ],
      },
    ],
  },

  // -- questions -------------------------------------------------------------------------------------
  {
    id: "q-rounding",
    sessions: [
      {
        by: "sam", agent: "claude", repo: "storefront", at: day(9, "11:35"),
        turns: [
          {
            prompt: "Which of the two money helpers should I use for a price on a card? They look the same.",
            steps: [step("", read("src/lib/money.ts"), run("rg -n 'formatPrice|formatMoney' src | wc -l", "34"))],
            reply: "Use formatPrice. It drops the cents on round amounts, which is what product cards do everywhere else. formatMoney always shows them and is meant for invoices and order totals.",
            summary: { title: "Which money helper to use", description: "A question about two similar helpers. formatPrice is for product cards and drops the cents on round amounts; formatMoney always shows them and is for totals.", keywords: ["money helpers", "formatting"] },
          },
        ],
      },
    ],
  },
];
