import { useState, type CSSProperties } from "react";
import type { GraphNode } from "../api/types";
import { cn } from "../lib/utils";
import { field, nameOf, principalFor } from "../model";
import { useWork } from "../workspace";

interface AvatarProps {
  node?: GraphNode;
  fallback?: string;
  identity?: string;
  agent?: boolean;
  full?: boolean;
  wrap?: boolean;
  size?: "xs" | "sm" | "md";
  decorative?: boolean;
  title?: string;
}

export function Avatar({ node, fallback, identity, agent, full, wrap, size = "sm", decorative, title }: AvatarProps) {
  const name = node ? nameOf(node) : fallback;
  const photo = field(node, "avatar_url");
  const [failed, setFailed] = useState("");
  if (!name) return null;
  const words = name
    .trim()
    .split(/[\s_./:-]+/u)
    .filter(Boolean);
  // A role prefix like "[Advisor]" should contribute an A, not a bracket.
  const first = (s = "") => Array.from(s.replace(/^\p{P}+/u, ""))[0] ?? "";
  const initials =
    (first(words[0]) + (words.length > 1 ? first(words.at(-1)) : "")).toLocaleUpperCase() || "?";
  const id = node?.id ?? identity ?? name;
  let hash = 0;
  for (const c of id) hash = (Math.imul(hash, 31) + c.charCodeAt(0)) >>> 0;
  const isAgent = agent ?? node?.node_type === "agent";
  const description = title ?? (isAgent ? name + " · agent" : name);
  return (
    <span className={cn("inline-flex min-w-0 max-w-full items-center gap-1.5 align-middle", !full && "shrink-0", wrap && "items-start")} title={description}>
      <span
        className={cn("principal-avatar", "principal-avatar-" + size, isAgent && "principal-avatar-agent")}
        style={{ "--avatar-hue": (hash % 12) * 30 } as CSSProperties}
        role={full || decorative ? undefined : "img"}
        aria-label={full || decorative ? undefined : description}
        aria-hidden={full || decorative || undefined}
      >
        {photo && photo !== failed && /^(https?:\/\/|\/(?!\/))/.test(photo) ? (
          <img src={photo} alt="" referrerPolicy="no-referrer" onError={() => setFailed(photo)} />
        ) : (
          initials
        )}
      </span>
      {full && <span className={wrap ? "min-w-0 whitespace-normal wrap-anywhere" : "truncate"}>{name}{isAgent && <span className="sr-only"> (agent)</span>}</span>}
    </span>
  );
}

export function ActorAvatar({
  actor,
  ...props
}: Omit<AvatarProps, "node" | "fallback"> & { actor?: string }) {
  const { graph } = useWork();
  return <Avatar {...props} node={principalFor(graph, actor)} fallback={actor || "Unknown"} />;
}
