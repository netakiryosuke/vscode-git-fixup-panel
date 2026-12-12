import * as path from 'path';
import * as vscode from 'vscode';
import { getConflictFiles, runAutosquash, runGitRebaseAbort } from '../git/repository';

const SHOW_BUTTON = 'Show Conflicts';
const RESOLVE_BUTTON = 'Resolve Conflicts';
const ABORT_BUTTON = 'Abort Rebase';
const MAX_CONFLICT_FILE_DISPLAY = 3;

async function abortRebase(repoPath: string): Promise<void> {
	try {
		await runGitRebaseAbort(repoPath);
	} catch (abortErr) {
		vscode.window.showErrorMessage(`Failed to run git rebase --abort: ${abortErr instanceof Error ? abortErr.message : String(abortErr)}`);
		return;
	}
	await reportCompletion(repoPath, 'Rebase aborted.');
}

export async function executeAutosquash(sha: string, repoPath: string): Promise<void> {
	try {
		await runAutosquash(sha, repoPath);
	} catch (err) {
		await handleAutosquashError(err, repoPath);
		return;
	}
	await reportCompletion(repoPath, 'Autosquash rebase completed.');
}

async function reportCompletion(repoPath: string, message: string): Promise<void> {
	// autostash の復元が競合しても Git の終了コードは 0 になる
	let files: string[];
	try {
		files = await getConflictFiles(repoPath);
	} catch {
		vscode.window.showWarningMessage(`${message} Could not verify whether local changes were restored. Check Git status and the stash list.`);
		return;
	}
	if (files.length === 0) {
		vscode.window.showInformationMessage(message);
		return;
	}
	const answer = await vscode.window.showWarningMessage(
		`${message} Restoring local changes caused conflicts. Your changes are preserved in the stash.`,
		SHOW_BUTTON
	);
	if (answer === SHOW_BUTTON) {
		await openConflictFiles(repoPath, files);
	}
}

async function openConflictFiles(repoPath: string, files: string[]): Promise<void> {
	for (const file of files) {
		const uri = vscode.Uri.file(path.join(repoPath, file));
		await vscode.window.showTextDocument(uri, { preview: false });
	}
}

async function handleAutosquashError(err: unknown, repoPath: string): Promise<void> {
	// locale非依存なコンフリクト判定: unmerged pathが存在するかで判断する
	let conflictFiles: string[] = [];
	try {
		conflictFiles = await getConflictFiles(repoPath);
	} catch {
		// ファイル取得に失敗した場合はコンフリクトではないと判断し、通常エラーとして扱う
	}

	if (conflictFiles.length === 0) {
		vscode.window.showErrorMessage(`Failed to run git rebase --autosquash: ${err instanceof Error ? err.message : String(err)}`);
		return;
	}

	const displayed = conflictFiles.slice(0, MAX_CONFLICT_FILE_DISPLAY).join(', ');
	const extra = conflictFiles.length > MAX_CONFLICT_FILE_DISPLAY
		? ` and ${conflictFiles.length - MAX_CONFLICT_FILE_DISPLAY} more`
		: '';
	const fileInfo = `${displayed}${extra}`;

	const answer = await vscode.window.showErrorMessage(
		`Conflicts detected (${fileInfo}).`,
		RESOLVE_BUTTON,
		ABORT_BUTTON
	);

	if (answer === RESOLVE_BUTTON) {
		await openConflictFiles(repoPath, conflictFiles);
	} else if (answer === ABORT_BUTTON) {
		await abortRebase(repoPath);
	}
}
