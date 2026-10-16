import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { type FormEvent, useRef } from "react";
import {
    repositoriesQuery,
    repositoryParams,
    trackRepository,
} from "../api/repositories.ts";
import { CONTROL_CLASS } from "../components/ui/control.ts";

/** `/repos/new`: tracks `owner/repo`, then opens its Settings tab under GitHub's casing. */
export const AddRepositoryPage = () => {
    const field = useRef<HTMLInputElement>(null);
    const queryClient = useQueryClient();
    const navigate = useNavigate();
    const track = useMutation({
        mutationFn: trackRepository,
        onSuccess: async (repository) => {
            await queryClient.invalidateQueries({
                queryKey: repositoriesQuery.queryKey,
            });
            await navigate({
                to: "/repos/$owner/$repo/settings",
                params: repositoryParams(repository),
            });
        },
    });
    // Uncontrolled: the slug is read from the form when it is submitted.
    const submit = (event: FormEvent) => {
        event.preventDefault();
        const slug = field.current?.value.trim() ?? "";
        if (slug !== "") track.mutate(slug);
    };
    return (
        <section className="p-8">
            <h1 className="text-2xl font-semibold">Add a repository</h1>
            <form
                className="mt-4 flex max-w-md flex-col gap-3"
                onSubmit={submit}
            >
                <label className="flex flex-col gap-1">
                    <span>Repository</span>
                    <input
                        className="rounded border px-2 py-1"
                        placeholder="owner/repo"
                        autoComplete="off"
                        spellCheck={false}
                        ref={field}
                        name="repository"
                        required
                    />
                </label>
                <p className="text-sm text-muted-foreground">
                    Tracking writes an empty repository configuration file.
                    Ralphie changes nothing on GitHub until you start a run.
                </p>
                {track.error !== null && (
                    <p role="alert" className="text-destructive">
                        {track.error.message}
                    </p>
                )}
                <button
                    type="submit"
                    className={`self-start ${CONTROL_CLASS}`}
                    disabled={track.isPending}
                >
                    Add repository
                </button>
            </form>
        </section>
    );
};