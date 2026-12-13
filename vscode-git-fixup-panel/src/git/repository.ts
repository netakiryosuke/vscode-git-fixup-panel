import * as vscode from 'vscode';
import * as path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { GitExtension, Repository } from '../types/git';

const execFileAsync = promisify(execFile);

const COMMIT_LOG_COUNT = 20;
const NOT_ANCESTOR_EXIT_CODE = 1;
// SHA-1は40桁の16進数
const SHA_PATTERN = /^[0-9a-f]{40}$/;

const GIT_ENV = { ...process.env, GIT_TERMINAL_PROMPT: '0' };

// vscode.git の git.path 設定を尊重する。未設定なら PATH 上の git を使う
export function getGitExecutable(): string {
	return vscode.workspace.getConfiguration('git').get<string>('path') || 'git';
}

export interface CommitEntry extends vscode.QuickPickItem {
	sha: string;
}

export class FixupTargetNotInHistoryError extends Error {
	constructor() {
		super('Cannot fix up this commit. Select a commit in the current HEAD history.');
		this.name = 'FixupTargetNotInHistoryError';
	}
}

export function getRepository(repoPath?: string): Repository | undefined {
	const gitExtension = vscode.extensions.getExtension<GitExtension>('vscode.git')?.exports;
	// enabled未チェックのままgetAPIを呼ぶと無効状態で予期しない値が返る
	if (!gitExtension?.enabled) {
		return undefined;
	}
	const git = gitExtension.getAPI(1);
	if (!git) {
		return undefined;
	}
	// An explicit target must never fall back to the active editor or another repository.
	if (repoPath !== undefined) {
		return git.repositories.find(repo => path.relative(repo.rootUri.fsPath, repoPath) === '');
	}
	// マルチルートワークスペース対応: アクティブエディタのURIに一致するリポジトリを優先する
	const activeUri = vscode.window.activeTextEditor?.document.uri;
	if (activeUri) {
		const matched = git.repositories.find(repo => {
			const rootPath = repo.rootUri.fsPath;
			return activeUri.fsPath === rootPath || activeUri.fsPath.startsWith(rootPath + path.sep);
		});
		if (matched) {
			return matched;
		}
	}
	// 一致しない場合は最初のリポジトリにフォールバック
	return git.repositories[0];
}

export async function getCommitLog(repoPath: string): Promise<CommitEntry[]> {
	const { stdout } = await execFileAsync(
		getGitExecutable(),
		['log', '--pretty=format:%H %s', `-${COMMIT_LOG_COUNT}`],
		{ cwd: repoPath, env: GIT_ENV }
	);

	return stdout.trim().split('\n').filter(Boolean).flatMap(line => {
		const sha = line.slice(0, 40);
		const message = line.slice(41);
		if (!SHA_PATTERN.test(sha)) {
			return [];
		}
		return [{ sha, label: message, description: sha.slice(0, 7) }];
	});
}

export async function getFixupTarget(sha: string, repoPath: string): Promise<CommitEntry> {
	if (!SHA_PATTERN.test(sha)) {
		throw new Error('Expected a full commit SHA.');
	}
	// Graphs also contain other branches; those targets cannot be autosquashed into HEAD.
	try {
		await execFileAsync(getGitExecutable(), ['merge-base', '--is-ancestor', sha, 'HEAD'], {
			cwd: repoPath, env: GIT_ENV,
		});
	} catch (err) {
		// Exit code 1 is a negative ancestry result, not a Git execution failure.
		if (err instanceof Error && 'code' in err && err.code === NOT_ANCESTOR_EXIT_CODE) {
			throw new FixupTargetNotInHistoryError();
		}
		throw err;
	}
	const { stdout } = await execFileAsync(getGitExecutable(), ['show', '-s', '--format=%s', sha], {
		cwd: repoPath, env: GIT_ENV,
	});
	return { sha, label: stdout.trimEnd(), description: sha.slice(0, 7) };
}

export async function runGitFixup(sha: string, cwd: string): Promise<void> {
	await execFileAsync(getGitExecutable(), ['commit', `--fixup=${sha}`], { cwd, env: GIT_ENV });
}

export async function hasTrackedChanges(cwd: string): Promise<boolean> {
	// fixup 直後は VS Code の状態にコミット済みの変更が残っている場合がある
	const { stdout } = await execFileAsync(getGitExecutable(), ['status', '--porcelain', '-uno'], { cwd, env: GIT_ENV });
	return stdout.length > 0;
}

export async function runAutosquash(sha: string, repoPath: string): Promise<void> {
	// GIT_SEQUENCE_EDITOR でエディタを起動せず非インタラクティブに実行する
	await execFileAsync(getGitExecutable(), ['rebase', '-i', '--autosquash', '--autostash', `${sha}^`], {
		cwd: repoPath,
		env: { ...GIT_ENV, GIT_SEQUENCE_EDITOR: ':' },
	});
}

export async function getRootCommitSha(repoPath: string): Promise<string[]> {
	const { stdout } = await execFileAsync(
		getGitExecutable(),
		['rev-list', '--max-parents=0', 'HEAD'],
		{ cwd: repoPath, env: GIT_ENV }
	);
	return stdout.split('\n').map(line => line.trim()).filter(Boolean);
}

export async function runGitAddAll(cwd: string): Promise<void> {
	await execFileAsync(getGitExecutable(), ['add', '-A', '--', '.'], { cwd, env: GIT_ENV });
}

export async function runGitRestoreStaged(cwd: string): Promise<void> {
	await execFileAsync(getGitExecutable(), ['restore', '--staged', '.'], { cwd, env: GIT_ENV });
}

export async function getConflictFiles(cwd: string): Promise<string[]> {
	// core.quotepath=false で非ASCIIパスのエスケープを防ぎ、-z でNUL区切り出力にする
	const { stdout } = await execFileAsync(
		getGitExecutable(),
		['-c', 'core.quotepath=false', 'diff', '--name-only', '-z', '--diff-filter=U'],
		{ cwd, env: GIT_ENV }
	);
	return stdout.split('\0').filter(Boolean);
}

export async function runGitRebaseAbort(cwd: string): Promise<void> {
	await execFileAsync(getGitExecutable(), ['rebase', '--abort'], { cwd, env: GIT_ENV });
}
