<script setup lang="ts">
import { API, WorkspaceName, type WorkspaceCreateRequest } from "@lab/contracts";
import { ref } from "vue";
import { useApp } from "../app-context.ts";
import DataState from "../components/ui/DataState.vue";
import { useAction } from "../composables/usePolling.ts";
import { fmtBytes, fmtText } from "../lib/format.ts";
import { useWorkspaces } from "../resources.ts";

const props = withDefaults(defineProps<{ copy?: (text: string) => Promise<void> }>(), {
  copy: (text: string) => navigator.clipboard.writeText(text),
});

const ctx = useApp();
const list = useWorkspaces();
const action = useAction();

const NAME = new RegExp(WorkspaceName.pattern!);
const name = ref("");
const nameError = ref<string | null>(null);
const copied = ref<string | null>(null);

async function create() {
  action.clear();
  const candidate = name.value.trim();
  if (!NAME.test(candidate)) {
    nameError.value = "Use 2–40 lowercase letters, digits and hyphens, starting with a letter or digit.";
    return;
  }
  nameError.value = null;
  let created = false;
  await action.run(async () => {
    await ctx.api.post(API.workspaces, { name: candidate } satisfies WorkspaceCreateRequest);
    created = true;
  });
  if (!created) return;
  name.value = "";
  await list.refresh();
}

async function copyCommand(workspace: string, command: string) {
  try {
    await props.copy(command);
    copied.value = workspace;
  } catch {
    copied.value = null;
  }
}
</script>

<template>
  <div class="space-y-4">
    <h1 class="text-xl font-semibold">Workspaces</h1>

    <p class="card text-sm">
      Agent work runs on the worker through OpenCode. Open or resume a workspace over SSM with the command shown for
      it. There is no web terminal here, by design, and nothing on this page runs commands.
    </p>

    <DataState
      :has-data="list.data.value !== null"
      :loading="list.loading.value"
      :error="list.error.value"
      :empty="list.data.value?.items.length === 0"
      empty-text="No workspaces yet. Create one below, then open it on the worker with the lab CLI."
      @retry="list.refresh()"
    >
      <div class="card overflow-x-auto">
        <table class="table">
          <thead>
            <tr>
              <th scope="col">Name</th>
              <th scope="col">Session</th>
              <th scope="col">Pinned model</th>
              <th scope="col">Storage</th>
              <th scope="col">Last checkpoint</th>
              <th scope="col">Resume on the worker</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="workspace in list.data.value?.items ?? []" :key="workspace.name" :data-testid="`ws-row-${workspace.name}`">
              <td>
                <span class="font-semibold">{{ workspace.name }}</span>
                <span class="muted mono block text-xs break-all">{{ workspace.path }}</span>
                <span class="muted block text-xs">created {{ ctx.fmtTime(workspace.created_at) }}</span>
              </td>
              <td>{{ fmtText(workspace.session_state) }}</td>
              <td>{{ fmtText(workspace.pinned_profile_id) }}</td>
              <td class="tabular-nums">{{ fmtBytes(workspace.storage_bytes) }}</td>
              <td>{{ ctx.fmtTime(workspace.last_checkpoint_at) }}</td>
              <td>
                <code class="mono break-all">{{ workspace.resume_command }}</code>
                <button
                  type="button"
                  class="btn mt-1 block py-1 text-xs"
                  :data-testid="`ws-copy-${workspace.name}`"
                  @click="copyCommand(workspace.name, workspace.resume_command)"
                >
                  {{ copied === workspace.name ? "Copied" : "Copy command" }}
                </button>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </DataState>

    <section class="card" aria-labelledby="ws-create-title">
      <h2 id="ws-create-title" class="card-title">Create a workspace</h2>
      <form class="flex flex-wrap items-end gap-3" data-testid="ws-form" novalidate @submit.prevent="create">
        <div>
          <label class="label" for="ws-name">Name</label>
          <input
            id="ws-name"
            v-model="name"
            class="input mono w-72"
            data-testid="ws-name"
            maxlength="40"
            autocomplete="off"
            autocapitalize="off"
            spellcheck="false"
            :aria-invalid="nameError !== null"
            aria-describedby="ws-name-help"
          />
        </div>
        <button type="submit" class="btn btn-primary" :disabled="action.pending.value">{{ action.pending.value ? "Creating…" : "Create workspace" }}</button>
      </form>
      <p id="ws-name-help" class="muted mt-2 text-xs">
        2–40 characters: lowercase letters, digits and hyphens. The worker chooses the directory under its workspace root.
      </p>
      <p v-if="nameError" role="alert" data-testid="ws-name-error" class="mt-2 text-sm text-red-700 dark:text-red-300">{{ nameError }}</p>
      <p v-if="action.error.value" role="alert" data-testid="ws-create-error" class="mt-2 text-sm text-red-700 dark:text-red-300">{{ action.error.value }}</p>
    </section>
  </div>
</template>
