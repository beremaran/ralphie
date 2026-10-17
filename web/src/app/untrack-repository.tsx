import type { ReactNode } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { repositoriesQuery, untrackRepository } from "../api/repositories.ts";
import { CONTROL_CLASS } from "../components/ui/control.ts";

const UntrackDialog = ({
    repository,
    pending,
    failure,
    onCancel,
    onConfirm,
}: {
    readonly repository: string;
    readonly pending: boolean;
    readonly failure: string | undefined;
    readonly onCancel: () => void;
    readonly onConfirm: () => void;
}) => (
    <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="untrack-title"
        className="mt-4 rounded border p-4"
    >
        <h2 id="untrack-title" className="text-lg font-semibold">
            {`Untrack ${repository}?`}
        </h2>
        <p className="mt-2">
            {`This deletes repos/${repository}.yaml. Run history and GitHub are left alone: no issues, labels, branches or pull requests change, and tracking it again shows the same history.`}
        </p>
        {failure !== undefined && (
            <p role="alert" className="mt-2 text-destructive">
                {failure}
            </p>
        )}
        <div className="mt-3 flex gap-3">
            <button
                type="button"
                className={CONTROL_CLASS}
                disabled={pending}
                onClick={onConfirm}
            >
                {`Untrack ${repository}`}
            </button>
            <button
                type="button"
                className={CONTROL_CLASS}
                disabled={pending}
                onClick={onCancel}
            >
                Cancel
            </button>
        </div>
    </div>
);

/** The repository header's title, its Untrack button and the in-UI confirmation. */
export const RepositoryTitle = ({
    repository,
    children,
}: {
    readonly repository: string;
    readonly children?: ReactNode;
}) => {
    const [confirming, setConfirming] = useState(false);
    const queryClient = useQueryClient();
    const navigate = useNavigate();
    const untrack = useMutation({
        mutationFn: untrackRepository,
        onSuccess: async () => {
            await queryClient.invalidateQueries({
                queryKey: repositoriesQuery.queryKey,
            });
            setConfirming(false);
            // `/` opens the first remaining repository, or the empty state.
            await navigate({ to: "/" });
        },
    });
    const cancel = () => {
        untrack.reset();
        setConfirming(false);
    };
    return (
        <div>
            <div className="flex flex-wrap items-center gap-4">
                <h1 className="py-3 font-semibold">{repository}</h1>
                {children}
                <button
                    type="button"
                    className="ml-auto text-muted-foreground text-xs hover:text-destructive"
                    onClick={() => setConfirming(true)}
                >
                    Untrack
                </button>
            </div>
            {confirming && (
                <UntrackDialog
                    repository={repository}
                    pending={untrack.isPending}
                    failure={untrack.error?.message}
                    onCancel={cancel}
                    onConfirm={() => untrack.mutate(repository)}
                />
            )}
        </div>
    );
};