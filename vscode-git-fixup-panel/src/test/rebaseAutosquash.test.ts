import { readFile } from 'fs/promises';
import * as assert from 'assert';
import * as vscode from 'vscode';
import { Status } from '../types/git';
import { fixupCommand } from '../commands/fixup';
import { rebaseAutosquashCommand } from '../commands/rebaseAutosquash';
import { CommitEntry } from '../git/repository';
import { commitAll, createTestRepository, runGit, TestRepository, writeFile } from './gitTestUtils';

const gitRepository = require('../git/repository') as typeof import('../git/repository');
const commitPicker = require('../commands/pickRebaseCommit') as typeof import('../commands/pickRebaseCommit');
const TEST_TIMEOUT_MS = 60_000;

suite('Rebase Autosquash Command Test Suite', function () {
	this.timeout(TEST_TIMEOUT_MS);
	const originalGetRepository = gitRepository.getRepository;
	const originalPickRebaseCommit = commitPicker.pickRebaseCommit;
	const originalWarning = vscode.window.showWarningMessage;
	const originalShowTextDocument = vscode.window.showTextDocument;
	const originalInformation = vscode.window.showInformationMessage;
	const originalError = vscode.window.showErrorMessage;
	let repo: TestRepository;
	let target: CommitEntry;
	let originalHead: string;
	let pickerOpened: Promise<void>;
	let resolveSelection: (selected: CommitEntry | undefined) => void;
	let command: Promise<void> | undefined;
	let suggestion: CommitEntry | undefined;
	let warnings: string[];
	let information: string[];
	let errors: string[];

	setup(async () => {
		command = undefined;
		suggestion = undefined;
		warnings = [];
		information = [];
		errors = [];
		repo = await createTestRepository();
		await writeFile(repo.path, 'example.txt', 'root\n');
		await commitAll(repo.path, 'root');
		await writeFile(repo.path, 'example.txt', 'target\n');
		const sha = await commitAll(repo.path, 'target');
		target = { sha, label: 'target', description: sha.slice(0, 7) };
		await writeFile(repo.path, 'example.txt', 'fixed\n');
		await runGit(repo.path, ['add', 'example.txt']);
		await gitRepository.runGitFixup(sha, repo.path);
		originalHead = (await runGit(repo.path, ['rev-parse', 'HEAD'])).trim();

		gitRepository.getRepository = () => ({
			rootUri: vscode.Uri.file(repo.path),
			inputBox: { value: '' },
			state: { HEAD: undefined, workingTreeChanges: [], indexChanges: [], mergeChanges: [] },
			commit: async () => undefined,
		});
		const selection = new Promise<CommitEntry | undefined>(resolve => { resolveSelection = resolve; });
		pickerOpened = new Promise<void>(resolve => {
			commitPicker.pickRebaseCommit = (_commits, suggested) => {
				suggestion = suggested;
				resolve();
				return selection;
			};
		});
		vscode.window.showWarningMessage = async (message: string) => {
			warnings.push(message);
			return undefined;
		};
		vscode.window.showInformationMessage = async (message: string) => {
			information.push(message);
			return undefined;
		};
		vscode.window.showErrorMessage = async (message: string) => {
			errors.push(message);
			return undefined;
		};
	});

	teardown(async () => {
		try {
			resolveSelection?.(undefined);
			await command;
		} finally {
			gitRepository.getRepository = originalGetRepository;
			commitPicker.pickRebaseCommit = originalPickRebaseCommit;
			vscode.window.showWarningMessage = originalWarning;
			vscode.window.showTextDocument = originalShowTextDocument;
			vscode.window.showInformationMessage = originalInformation;
			vscode.window.showErrorMessage = originalError;
			await repo?.dispose();
		}
	});

	test('waits for selection, then rebases without another confirmation', async () => {
		command = rebaseAutosquashCommand();
		await pickerOpened;
		assert.strictEqual(suggestion?.sha, target.sha);
		assert.strictEqual((await runGit(repo.path, ['rev-parse', 'HEAD'])).trim(), originalHead);
		assert.deepStrictEqual(information, []);

		resolveSelection(target);
		await command;
		assert.deepStrictEqual(warnings, []);
		assert.deepStrictEqual(errors, []);
		assert.deepStrictEqual(information, ['Autosquash rebase completed.']);
		assert.deepStrictEqual((await runGit(repo.path, ['log', '--format=%s'])).trim().split('\n'), ['target', 'root']);
		assert.strictEqual(await runGit(repo.path, ['show', 'HEAD:example.txt']), 'fixed\n');
	});

	test('offers autostash after a partial fixup and restores the unstaged edit', async () => {
		await writeFile(repo.path, 'example.txt', 'staged\n');
		await runGit(repo.path, ['add', 'example.txt']);
		await writeFile(repo.path, 'example.txt', 'local\n');
		const repository = gitRepository.getRepository()!;
		const uri = vscode.Uri.file(`${repo.path}/example.txt`);
		const change = { uri, originalUri: uri, renameUri: undefined };
		repository.state.indexChanges.push({ ...change, status: Status.INDEX_MODIFIED });
		repository.state.workingTreeChanges.push({ ...change, status: Status.MODIFIED });
		gitRepository.getRepository = () => repository;
		const originalQuickPick = vscode.window.showQuickPick;
		try {
			vscode.window.showQuickPick = (async () => target) as unknown as typeof originalQuickPick;
			vscode.window.showWarningMessage = (async (message: string) => {
				warnings.push(message);
				return 'Rebase now';
			}) as typeof originalWarning;
			await fixupCommand();
		} finally {
			vscode.window.showQuickPick = originalQuickPick;
		}

		assert.deepStrictEqual(errors, []);
		assert.strictEqual(warnings.length, 1);
		assert.match(warnings[0], /temporarily stash/);
		assert.strictEqual(information.at(-1), 'Autosquash rebase completed.');
		assert.strictEqual(await runGit(repo.path, ['show', 'HEAD:example.txt']), 'staged\n');
		assert.strictEqual(await readFile(uri.fsPath, 'utf8'), 'local\n');
	});

	test('restores tracked edits and leaves untracked files alone', async () => {
		await writeFile(repo.path, 'example.txt', 'local\n');
		await writeFile(repo.path, 'untracked.txt', 'untouched\n');
		assert.ok(await gitRepository.hasTrackedChanges(repo.path));
		resolveSelection(target);
		await rebaseAutosquashCommand();

		assert.deepStrictEqual(information, ['Autosquash rebase completed.']);
		assert.deepStrictEqual(warnings, []);
		assert.strictEqual(await readFile(`${repo.path}/example.txt`, 'utf8'), 'local\n');
		assert.strictEqual(await readFile(`${repo.path}/untracked.txt`, 'utf8'), 'untouched\n');
		assert.strictEqual(await runGit(repo.path, ['stash', 'list']), '');
	});

	test('opens autostash conflicts from the warning without offering abort', async () => {
		await writeFile(repo.path, 'example.txt', 'second\n');
		await commitAll(repo.path, 'second');
		await writeFile(repo.path, 'example.txt', 'fixed\n');
		await runGit(repo.path, ['add', 'example.txt']);
		await gitRepository.runGitFixup(target.sha, repo.path);
		await writeFile(repo.path, 'example.txt', 'local\n');
		vscode.window.showWarningMessage = (async (message: string, ...actions: unknown[]) => {
			warnings.push(message);
			assert.deepStrictEqual(actions, ['Show Conflicts']);
			return 'Show Conflicts';
		}) as typeof originalWarning;
		const opened: { uri: string; options: vscode.TextDocumentShowOptions }[] = [];
		vscode.window.showTextDocument = (async (uri: vscode.Uri, options: vscode.TextDocumentShowOptions) => {
			// Windows のドライブ文字の大小を正規化した URI で比較する
			opened.push({ uri: uri.toString(), options });
		}) as unknown as typeof originalShowTextDocument;
		resolveSelection(target);
		await rebaseAutosquashCommand();

		assert.deepStrictEqual(information, []);
		assert.deepStrictEqual(errors, []);
		assert.strictEqual(warnings.length, 1);
		assert.match(warnings[0], /Restoring local changes caused conflicts/);
		const expectedUri = vscode.Uri.joinPath(vscode.Uri.file(repo.path), 'example.txt');
		assert.deepStrictEqual(opened, [{ uri: expectedUri.toString(), options: { preview: false } }]);
		assert.deepStrictEqual(await gitRepository.getConflictFiles(repo.path), ['example.txt']);
		assert.strictEqual(await runGit(repo.path, ['show', 'HEAD:example.txt']), 'second\n');
		assert.strictEqual(await runGit(repo.path, ['show', 'stash:example.txt']), 'local\n');
	});

	test('leaves history untouched when the picker is cancelled', async () => {
		command = rebaseAutosquashCommand();
		await pickerOpened;
		resolveSelection(undefined);
		await command;
		assert.strictEqual((await runGit(repo.path, ['rev-parse', 'HEAD'])).trim(), originalHead);
		assert.deepStrictEqual(warnings, []);
		assert.deepStrictEqual(information, []);
		assert.deepStrictEqual(errors, []);
	});

	test('reports a rebase failure without showing a success notification', async () => {
		command = rebaseAutosquashCommand();
		await pickerOpened;
		resolveSelection({ ...target, sha: '0'.repeat(40) });
		await command;
		assert.strictEqual((await runGit(repo.path, ['rev-parse', 'HEAD'])).trim(), originalHead);
		assert.deepStrictEqual(warnings, []);
		assert.deepStrictEqual(information, []);
		assert.strictEqual(errors.length, 1);
		assert.match(errors[0], /Failed to run git rebase --autosquash:/);
	});
});
