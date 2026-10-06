// Class names shared by the settings forms. They live in a plain module: a value exported from a
// "use client" file reaches a server component as a reference, not as the string.
export const field = "w-full rounded-md border border-line bg-surface px-2 py-1.5 text-body text-ink";
export const label = "flex flex-col gap-1 text-meta text-muted";
/** A compact control inside a row. */
export const cell = "rounded-md border border-line bg-surface px-1.5 py-1 text-body text-ink";
