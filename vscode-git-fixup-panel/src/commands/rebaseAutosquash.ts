import * as vscode from 'vscode';
import {
	getRepository,
	getCommitLog,
	getRootCommitSha,
} from '../git/repository';
import { inferAutosquashBase } from '../git/inferAutosquashBase';
import { executeAutosquash } from './autosquash';
import { pickRebaseCommit } from './pickRebaseCommit';

export async function rebaseAutosquashCommand(): Promise<void> {
	const repo = getRepository();
	if (!repo) {
		vscode.window.showErrorMessage('No Git repository found.');
		return;
	}

	if (repo.state.mergeChanges.length > 0) {
		vscode.window.showWarningMessage('Resolve merge conflicts before rebasing.');
		return;
	}

	const repoPath = repo.rootUri.fsPath;
	let commits;
	try {
		commits = await getCommitLog(repoPath);
	} catch (err) {
		vscode.window.showErrorMessage(`Failed to retrieve commit log: ${err instanceof Error ? err.message : String(err)}`);
		return;
	}

	if (commits.length === 0) {
		vscode.window.showErrorMessage('No commit history found.');
		return;
	}

	// ルートコミットはrebase対象にできないため除外する
	let rootShas: string[];
	try {
		rootShas = await getRootCommitSha(repoPath);
	} catch (err) {
		vscode.window.showErrorMessage(`Failed to retrieve root commit: ${err instanceof Error ? err.message : String(err)}`);
		return;
	}
	const commitsForRebase = commits.filter(c => !rootShas.includes(c.sha));
	if (commitsForRebase.length === 0) {
		vscode.window.showErrorMessage('No rebaseable commits. At least two commits are required.');
		return;
	}

	const suggested = await inferAutosquashBase(repoPath, commits);
	const selected = await pickRebaseCommit(commitsForRebase, suggested, repo.state.indexChanges.length > 0);

	if (!selected) {
		return;
	}

	await executeAutosquash(selected.sha, repoPath);
}
