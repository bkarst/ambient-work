// Mobile: the shopping app, in Flutter. The team counts a run of some tests as tested, and shows
// summaries only, never prompts.
import { ago, branch, commit, day, edit, fails, merge, pr, push, read, run, step, type Story } from "../story";

export const MOBILE: Story[] = [
  // -- planned ---------------------------------------------------------------------------------------
  {
    id: "remember-payment",
    plan: {
      by: "mateo", at: day(4, "09:35"), team: "MOB", owner: "mateo", priority: "P1", due: 8, repo: "mobile-app",
      title: "Remember the last payment method",
      description: "Returning customers pick the same card every time. Select it for them and keep the change one tap away.",
      criteria: ["The last method used is selected at checkout", "An expired card is never selected", "Signing out forgets it"],
    },
  },
  { id: "tablet-landscape", plan: { by: "ingrid", at: day(8, "13:25"), team: "MOB", priority: "P3", repo: "mobile-app", title: "Support landscape on tablets", description: "The app is locked to portrait. About 4% of sessions are on a tablet." } },
  { id: "ask-after-order", plan: { by: "mateo", at: day(12, "11:10"), team: "MOB", owner: "ingrid", priority: "P2", due: -4, repo: "mobile-app", title: "Ask to send notifications after the first order", description: "We ask on first launch, when nobody knows why they would want them, and most people say no." } },

  // -- in progress -----------------------------------------------------------------------------------
  {
    // The crash is reproduced and the test is red: Tests failing, in front of Mateo.
    id: "push-crash",
    plan: {
      by: "mateo", at: day(1, "09:10"), team: "MOB", owner: "mateo", priority: "P0", due: 1, repo: "mobile-app",
      title: "Fix the crash when opening a notification",
      description: "Crash reports went up fourfold since 4.12. All of them start from tapping an order notification while the app is closed.",
      criteria: ["Opening an order notification from a closed app shows the order", "A notification for a deleted order shows a message"],
    },
    sessions: [
      {
        by: "mateo", agent: "claude", repo: "mobile-app", branch: "fix-push-crash", at: ago(74),
        turns: [
          {
            prompt: "{key:push-crash}: reproduce it in a test before touching anything.",
            digging: 5,
            steps: [
              step("", read("lib/push/handler.dart"), read("lib/main.dart")),
              step("The handler opens the order screen before the session has been restored.", edit("test/push_test.dart")),
              step("", fails("flutter test", "00:14 +143 -1: test/push_test.dart: opens the order from a cold start [E]\n  Null check operator used on a null value\n  package:shop/push/handler.dart 41:28\n00:31 +186 -1: Some tests failed.")),
            ],
            reply: "Reproduced. Tapping a notification while the app is closed opens the order screen before the saved session has been read, so there is no signed-in customer yet. The new test fails in the same place as the crash reports.",
            summary: { title: "Fix the crash when opening a notification", description: "Tapping an order notification with the app closed opens the order screen before the saved session is read, which crashes. A new test reproduces it and fails as expected. The fix has not been written yet.", keywords: ["crash", "push notifications", "session", "cold start"] },
          },
          {
            after: 9,
            prompt: "Good. Hold the notification until the session is ready, then open it.",
            steps: [
              step("", edit("lib/push/handler.dart"), edit("lib/auth/session.dart")),
              step("", fails("flutter test test/push_test.dart", "00:06 +11 -1: test/push_test.dart: shows a message when the order is gone [E]\n  Expected: exactly one matching candidate\n    Actual: _TextWidgetFinder:<zero widgets with text \"This order is no longer available\">\n00:07 +11 -1: Some tests failed.")),
            ],
            reply: "The crash is gone: the notification waits for the session and then opens the order. The test for a deleted order still fails, because the screen stays on its spinner when the server answers 404.",
            summary: { title: "Fix the crash when opening a notification", description: "Notifications now wait for the saved session before opening the order, which stops the crash on a closed app. One test still fails: when the order has been deleted, the screen keeps loading instead of saying so.", keywords: ["crash", "push notifications", "session", "deleted order"] },
            then: [{ by: "mateo", do: "tick", criterion: 0, after: 5 }],
          },
        ],
      },
    ],
  },
  {
    // Nobody has touched it for over a week: Stalled.
    id: "offline-orders",
    sessions: [
      {
        by: "mateo", agent: "claude", repo: "mobile-app", branch: "offline-orders", at: day(9, "14:15"),
        turns: [
          {
            prompt: "Order history should open without a connection. Keep the last 50 orders on the phone and refresh them when we're online.",
            digging: 6,
            steps: [
              step("", read("lib/orders/order_list.dart"), read("lib/net/client.dart")),
              step("", edit("lib/orders/order_store.dart"), edit("lib/orders/order_list.dart")),
              step("", commit("Keep recent orders on the phone", 3)),
            ],
            reply: "The last 50 orders are kept on the phone and shown straight away, then refreshed when there is a connection. Two things are left: clearing them on sign-out, and tests. I'd do the first before anyone else uses this branch.",
            summary: { title: "Show order history offline", description: "The last 50 orders are stored on the phone, shown at once and refreshed when there is a connection. Stored orders are not cleared on sign-out yet, and there are no tests.", keywords: ["offline", "order history", "storage"] },
          },
        ],
      },
    ],
  },
  {
    id: "blurry-icon",
    sessions: [
      {
        by: "ingrid", agent: "claude", repo: "mobile-app", at: ago(26),
        turns: [
          {
            prompt: "the app icon looks blurry on the new Pixel, is it using the old sizes?",
            steps: [step("", run("ls android/app/src/main/res", "drawable\nmipmap-hdpi\nmipmap-mdpi\nmipmap-xhdpi\nmipmap-xxhdpi\nvalues")), step("", edit("android/app/src/main/res/mipmap-anydpi-v26/ic_launcher.xml"))],
            reply: "Yes. There is no adaptive icon, so Android scales up the old one. I've added the adaptive icon file; it needs the logo as a separate foreground image at 432 by 432. Do you have the original artwork?",
          },
        ],
      },
    ],
  },

  // -- tested ----------------------------------------------------------------------------------------
  {
    // Only one test file was run: enough for this team's rule, and it would not be for the others.
    id: "image-cache",
    sessions: [
      {
        by: "ingrid", agent: "claude", repo: "mobile-app", branch: "cache-product-images", at: day(2, "10:40"),
        turns: [
          {
            prompt: "Product photos are downloaded again every time you scroll back up. Cache them, but don't let the cache grow past 200 MB.",
            digging: 3,
            steps: [
              step("", read("lib/widgets/product_image.dart")),
              step("", edit("lib/widgets/product_image.dart"), edit("lib/net/image_cache.dart"), edit("test/image_cache_test.dart")),
              step("", run("flutter test test/image_cache_test.dart", "00:05 +12: All tests passed!")),
            ],
            reply: "Photos are kept on the phone up to 200 MB, and the ones not seen for longest go first. Scrolling back up no longer downloads anything. The cache's tests pass.",
            summary: { title: "Cache product photos on the phone", description: "Product photos were downloaded again on every scroll. They are now cached up to 200 MB, dropping the least recently seen first. The cache's own tests pass; the full suite has not been run.", keywords: ["images", "cache", "scrolling"] },
          },
        ],
      },
    ],
  },
  {
    id: "app-start",
    sessions: [
      {
        by: "mateo", agent: "codex", repo: "mobile-app", at: day(5, "11:45"),
        turns: [
          {
            prompt: "Cold start takes 3.1 seconds on a cheap Android phone. Get it under 2 without changing what the first screen shows.",
            digging: 8,
            steps: [
              step("", branch("faster-start"), run("flutter run --profile --trace-startup", "timeToFirstFrameMicros: 3104418")),
              step("Five services start one after another before the first frame. Only two are needed for it.", edit("lib/main.dart"), edit("lib/push/handler.dart")),
              step("", run("flutter test", "00:33 +184: All tests passed!"), run("flutter run --profile --trace-startup", "timeToFirstFrameMicros: 1721903")),
            ],
            reply: "Cold start went from 3.1 to 1.7 seconds on the same phone. Analytics, push and remote settings now start after the first frame. All tests pass.",
            summary: { title: "Cut the app's cold start to 1.7 seconds", description: "Cold start on a low-end Android phone falls from 3.1 to 1.7 seconds. Analytics, push and remote settings now start after the first frame instead of before it. All tests pass; it still needs a commit and a try on an iPhone.", keywords: ["cold start", "performance", "Android"] },
          },
        ],
      },
    ],
  },

  // -- completed -------------------------------------------------------------------------------------
  {
    id: "order-times",
    sessions: [
      {
        by: "mateo", agent: "claude", repo: "mobile-app", branch: "app-57-order-times", at: day(6, "09:25"),
        turns: [
          {
            prompt: "Orders placed late in the evening show tomorrow's date. We must be showing UTC. Show the phone's time zone everywhere.",
            digging: 3,
            steps: [
              step("", run("rg -n 'DateTime.parse' lib", "lib/orders/order_list.dart:38\nlib/orders/order_detail.dart:61\nlib/orders/tracking.dart:22")),
              step("", edit("lib/orders/order_list.dart"), edit("lib/orders/order_detail.dart"), edit("lib/orders/tracking.dart"), edit("test/orders_test.dart")),
              step("", run("flutter test", "00:32 +181: All tests passed!")),
              step("", commit("APP-57 Show order times in the phone's time zone", 4)),
              step("", push(), pr(655, "Show order times in the phone's time zone")),
            ],
            reply: "Order dates and times follow the phone's time zone in the list, the order page and tracking. All tests pass and pull request 655 is open.",
            summary: { title: "Show order times in the phone's time zone", description: "Orders placed late in the evening showed the next day's date because times were shown in UTC. The list, the order page and tracking now use the phone's time zone. All tests pass and pull request 655 is open.", keywords: ["orders", "time zone", "dates"] },
          },
        ],
      },
    ],
  },
  {
    id: "haptics",
    sessions: [
      {
        by: "ingrid", agent: "cursor", repo: "mobile-app", branch: "cart-haptics", at: day(7, "15:30"),
        turns: [
          {
            prompt: "Add a light vibration when something goes in the cart, and respect the phone's setting for it. Open a PR.",
            steps: [
              step("", edit("lib/cart/cart_screen.dart"), edit("lib/widgets/add_button.dart")),
              step("", commit("Light haptic feedback when adding to the cart", 2)),
              step("", push(), pr(649, "Light haptic feedback when adding to the cart")),
            ],
            reply: "Adding to the cart gives a light tap, and nothing when vibration is turned off on the phone. Pull request 649 is open. It can only be felt on a real device, so I have not tested it.",
            summary: { title: "Add haptic feedback to the cart button", description: "Adding an item to the cart gives a light vibration, unless the phone has vibration turned off. Pull request 649 is open. It has not been tested and needs a try on a real phone.", keywords: ["haptics", "cart"] },
          },
        ],
      },
    ],
  },

  // -- deployed --------------------------------------------------------------------------------------
  {
    id: "release-412",
    sessions: [
      {
        by: "mateo", agent: "claude", repo: "mobile-app", branch: "release-4.12", at: day(3, "15:15"),
        turns: [
          {
            prompt: "Prepare 4.12: bump the version, write the release notes from what was merged since 4.11, run everything and send it to both stores.",
            digging: 4,
            steps: [
              step("", run("git log --oneline v4.11..HEAD | wc -l", "27")),
              step("", edit("pubspec.yaml"), edit("fastlane/metadata/en-US/release_notes.txt")),
              step("", run("flutter test", "00:32 +183: All tests passed!")),
              step("", commit("Release 4.12", 2), push()),
              step("", run("fastlane release", "Uploaded build 412 to App Store Connect\nUploaded build 412 to Google Play\nfastlane.tools finished successfully")),
            ],
            reply: "Version 4.12 is with both stores. The release notes cover the 27 changes since 4.11 in five lines. Apple's review usually takes about a day.",
            summary: { title: "Release version 4.12 to both stores", description: "Version 4.12 covers 27 changes since 4.11, with release notes written from them. All tests passed and the build was uploaded to the App Store and Google Play.", keywords: ["release", "4.12", "App Store", "Google Play"] },
          },
        ],
      },
    ],
  },
  {
    id: "login-loop",
    sessions: [
      {
        by: "ingrid", agent: "claude", repo: "mobile-app", branch: "app-61-login-loop", at: day(11, "10:05"),
        turns: [
          {
            prompt: "After resetting a password the app keeps sending people back to the login screen until they reinstall it.",
            digging: 5,
            steps: [
              step("", read("lib/auth/session.dart"), read("lib/net/client.dart")),
              step("The old refresh token stays on the phone. Each launch tries it, is refused, and signs the customer out again.", edit("lib/auth/session.dart"), edit("test/session_test.dart")),
              step("", run("flutter test", "00:31 +177: All tests passed!")),
              step("", commit("APP-61 Forget the refresh token after a password reset", 2), push()),
              step("", pr(641, "Forget the refresh token after a password reset"), merge(641, "Forget the refresh token after a password reset")),
            ],
            reply: "The app drops the old token as soon as the server refuses it, so signing in once is enough. Merged in pull request 641.",
            summary: { title: "Fix the login loop after a password reset", description: "After a password reset the app kept retrying an old token and sent people back to the login screen. It now forgets the token when the server refuses it. All tests pass and pull request 641 is merged.", keywords: ["login", "password reset", "refresh token"] },
          },
          {
            after: 25,
            prompt: "Support is getting a lot of these. Send it out as a patch release today.",
            steps: [step("", run("fastlane release patch:true", "Uploaded build 4113 to App Store Connect\nUploaded build 4113 to Google Play\nfastlane.tools finished successfully"))],
            reply: "Version 4.11.3 is with both stores, with an expedited review requested from Apple.",
            summary: { title: "Fix the login loop after a password reset", description: "After a password reset the app kept retrying an old token and sent people back to the login screen. It now forgets the token when the server refuses it. Merged in pull request 641 and released as 4.11.3.", keywords: ["login", "password reset", "refresh token", "patch release"] },
          },
        ],
      },
    ],
  },

  // -- questions -------------------------------------------------------------------------------------
  {
    id: "q-min-ios",
    sessions: [
      {
        by: "mateo", agent: "claude", repo: "mobile-app", at: day(8, "16:05"),
        turns: [
          {
            prompt: "What's the oldest iOS version we support, and what would we gain by dropping it?",
            steps: [step("", run("rg -n 'platform :ios' ios/Podfile", "2:platform :ios, '15.0'"), read("pubspec.yaml"))],
            reply: "iOS 15. Moving to 16 would let us remove two workarounds in the date picker and one older package. Nothing else in the app needs it.",
            summary: { title: "Oldest iOS version the app supports", description: "A question about platform support. The app supports iOS 15 and later. Moving to 16 would remove two date picker workarounds and one package.", keywords: ["iOS", "platform support"] },
          },
        ],
      },
    ],
  },
];
