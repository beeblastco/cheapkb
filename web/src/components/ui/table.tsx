import * as React from "react";

import { cn } from "@/lib/utils";

// start: sticky left, opaque row tint, paint containment (Chromium drops sticky cells' paint at 2x).
// end: anchors the floated row actions; zero width with a mouse, a button's width on touch.
const PIN_CLASSES =
  "data-[pin]:sticky data-[pin]:z-1 data-[pin=start]:left-0 data-[pin=start]:contain-paint data-[pin=start]:bg-card data-[pin=start]:bg-[linear-gradient(var(--row-tint),var(--row-tint))] data-[pin=start]:pr-2! data-[pin=start]:shadow-[inset_-1px_0_var(--color-border)] data-[pin=start]:in-data-landed:animate-land-pinned data-[pin=start]:in-data-landed:motion-reduce:[animation-duration:0s] data-[pin=end]:right-0 data-[pin=end]:w-0 data-[pin=end]:p-0 data-[pin=end]:[@media(hover:none)]:w-10 data-[pin=end]:[@media(hover:none)]:bg-card data-[pin=end]:[@media(hover:none)]:bg-[linear-gradient(var(--row-tint),var(--row-tint))] data-[pin=end]:[@media(hover:none)]:shadow-[inset_1px_0_var(--color-border)]";

/** Renders a table inside a horizontally scrollable container. */
function Table({ className, ...props }: React.ComponentProps<"table">) {
  return (
    <div
      data-slot="table-container"
      className="@container relative w-full overflow-x-auto"
    >
      <table
        data-slot="table"
        className={cn("w-full caption-bottom text-sm", className)}
        {...props}
      />
    </div>
  );
}

function TableHeader({ className, ...props }: React.ComponentProps<"thead">) {
  return (
    <thead
      data-slot="table-header"
      className={cn("bg-card [&_tr]:border-b", className)}
      {...props}
    />
  );
}

function TableBody({ className, ...props }: React.ComponentProps<"tbody">) {
  return (
    <tbody
      data-slot="table-body"
      className={cn("[&_tr:last-child]:border-0", className)}
      {...props}
    />
  );
}

/** Renders the footer section of a table. */
function TableFooter({ className, ...props }: React.ComponentProps<"tfoot">) {
  return (
    <tfoot
      data-slot="table-footer"
      className={cn(
        "border-t bg-muted/50 font-medium [&>tr]:last:border-b-0",
        className,
      )}
      {...props}
    />
  );
}

/** Table row with hover and selected states; --row-tint repeats them for pinned cells. A landed
 * row flashes the brand color once when a document finishes indexing; a dimmed one is being
 * moved. */
function TableRow({
  className,
  dimmed = false,
  landed = false,
  ...props
}: React.ComponentProps<"tr"> & { dimmed?: boolean; landed?: boolean }) {
  return (
    <tr
      data-slot="table-row"
      data-dimmed={dimmed || undefined}
      data-landed={landed || undefined}
      className={cn(
        "border-b transition-colors data-dimmed:opacity-50 hover:bg-muted/50 hover:[--row-tint:color-mix(in_oklab,var(--color-muted)_50%,transparent)] has-aria-expanded:bg-muted/50 has-aria-expanded:[--row-tint:color-mix(in_oklab,var(--color-muted)_50%,transparent)] data-[state=selected]:bg-muted data-[state=selected]:[--row-tint:var(--color-muted)] data-landed:animate-land data-landed:motion-reduce:[animation-duration:0s]",
        className,
      )}
      {...props}
    />
  );
}

/** Renders a table header cell. */
function TableHead({ className, ...props }: React.ComponentProps<"th">) {
  return (
    <th
      data-slot="table-head"
      className={cn(
        "h-9 px-2 text-left align-middle font-medium whitespace-nowrap text-muted-foreground [&:has([role=checkbox])]:pr-0",
        PIN_CLASSES,
        className,
      )}
      {...props}
    />
  );
}

/** Renders a table body cell. */
function TableCell({ className, ...props }: React.ComponentProps<"td">) {
  return (
    <td
      data-slot="table-cell"
      className={cn(
        "px-2 py-1 align-middle whitespace-nowrap [&:has([role=checkbox])]:pr-0",
        PIN_CLASSES,
        className,
      )}
      {...props}
    />
  );
}

/** Row actions floated over a data-pin="end" cell. They fade in while the row is hovered,
 * has keyboard focus, is selected with a mouse, or is opened by its touch button. */
function TableRowActions({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="table-row-actions"
      className={cn(
        "pointer-events-none absolute inset-y-0 right-0 flex items-center gap-1 border-l bg-card bg-[linear-gradient(var(--row-tint),var(--row-tint))] px-2 opacity-0 transition-[opacity,visibility] duration-150 [@media(hover:hover)]:group-focus-visible/row:pointer-events-auto [@media(hover:hover)]:group-focus-visible/row:visible [@media(hover:hover)]:group-focus-visible/row:opacity-100 [@media(hover:hover)]:group-has-focus-visible/row:pointer-events-auto [@media(hover:hover)]:group-has-focus-visible/row:visible [@media(hover:hover)]:group-has-focus-visible/row:opacity-100 group-data-[actions-open=true]/row:pointer-events-auto group-data-[actions-open=true]/row:visible group-data-[actions-open=true]/row:opacity-100 motion-reduce:transition-none [@media(hover:hover)]:group-hover/row:pointer-events-auto [@media(hover:hover)]:group-hover/row:opacity-100 [@media(hover:hover)]:group-data-[state=selected]/row:pointer-events-auto [@media(hover:hover)]:group-data-[state=selected]/row:opacity-100 [@media(hover:none)]:invisible",
        className,
      )}
      {...props}
    />
  );
}

/** Renders the caption of a table. */
function TableCaption({
  className,
  ...props
}: React.ComponentProps<"caption">) {
  return (
    <caption
      data-slot="table-caption"
      className={cn("mt-4 text-sm text-muted-foreground", className)}
      {...props}
    />
  );
}

export {
  Table,
  TableHeader,
  TableBody,
  TableFooter,
  TableHead,
  TableRow,
  TableCell,
  TableCaption,
  TableRowActions,
};
