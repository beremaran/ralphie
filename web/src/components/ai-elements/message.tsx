// Copied from vercel/ai-elements@6a9d5b1822ffb10bba4bd97175f01edd7d8651cd
// (packages/elements/src/message.tsx). Owned code: edited freely, never
// re-synced. Local changes: only the parts Ralphie uses (no actions or
// branches), and the role is a local type instead of the `ai` SDK's.
import { cjk } from "@streamdown/cjk";
import { code } from "@streamdown/code";
import { math } from "@streamdown/math";
import { mermaid } from "@streamdown/mermaid";
import type { ComponentProps, HTMLAttributes } from "react";
import { memo } from "react";
import { Streamdown } from "streamdown";
import { cn } from "@/lib/utils.ts";

export type MessageRole = "system" | "user" | "assistant";

export type MessageProps = HTMLAttributes<HTMLDivElement> & {
    from: MessageRole;
};

export const Message = ({ className, from, ...props }: MessageProps) => (
    <div
        className={cn(
            "group flex w-full max-w-[95%] flex-col gap-2",
            from === "user" ? "is-user ml-auto justify-end" : "is-assistant",
            className,
        )}
        {...props}
    />
);

export type MessageContentProps = HTMLAttributes<HTMLDivElement>;

export const MessageContent = ({
    children,
    className,
    ...props
}: MessageContentProps) => (
    <div
        className={cn(
            "is-user:dark flex w-fit min-w-0 max-w-full flex-col gap-2 overflow-hidden text-sm",
            "group-[.is-user]:ml-auto group-[.is-user]:rounded-lg group-[.is-user]:bg-secondary group-[.is-user]:px-4 group-[.is-user]:py-3 group-[.is-user]:text-foreground",
            "group-[.is-assistant]:text-foreground",
            className,
        )}
        {...props}
    >
        {children}
    </div>
);

export type MessageResponseProps = ComponentProps<typeof Streamdown>;

const streamdownPlugins = { cjk, code, math, mermaid };

export const MessageResponse = memo(
    ({ className, ...props }: MessageResponseProps) => (
        <Streamdown
            className={cn(
                "size-full [&>*:first-child]:mt-0 [&>*:last-child]:mb-0",
                className,
            )}
            plugins={streamdownPlugins}
            {...props}
        />
    ),
    (prevProps, nextProps) =>
        prevProps.children === nextProps.children &&
        nextProps.isAnimating === prevProps.isAnimating,
);

MessageResponse.displayName = "MessageResponse";