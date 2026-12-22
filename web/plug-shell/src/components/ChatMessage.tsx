import type { ReactNode } from "react";
import { relTime } from "../model";

/** Shared reading layout. Callers own attribution, timestamps and delivery evidence. */
export function ChatMessage({ author, portrait, time, alignEnd, children }: {
  author: string; portrait?: ReactNode; time?: number; alignEnd: boolean; children: ReactNode;
}) {
  return <li className={"grid min-w-0 grid-cols-1 gap-1.5 text-sm leading-[1.55] wrap-anywhere " +
    (alignEnd ? "max-w-[88%] self-end justify-self-end" : "w-full")}>
    <div className={"flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground " +
      (alignEnd ? "justify-end" : "")}>
      <strong className={"flex min-w-0 items-center gap-2 " +
        (alignEnd ? "font-medium text-subtle-foreground" : "text-[13px] font-semibold text-foreground")}>
        {portrait}<span className="line-clamp-2 min-w-0" title={author}>{author}</span>
      </strong>
      {time != null && Number.isFinite(time) &&
        <time dateTime={new Date(time).toISOString()} title={new Date(time).toLocaleString()}>{relTime(time)}</time>}
    </div>
    <div className={"grid min-w-0 grid-cols-1 gap-2 [&_.markdown]:text-foreground " +
      (alignEnd ? "rounded-xl rounded-tr-sm bg-primary/10 px-3.5 py-2.5 dark:bg-primary/20" : "")}>
      {children}
    </div>
  </li>;
}
