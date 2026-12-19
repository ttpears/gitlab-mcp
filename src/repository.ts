import { isUtf8 } from 'node:buffer';
import { z } from 'zod';

const fileSchema = z.object({
  encoding: z.literal('base64'),
  content: z.string(),
  size: z.number().int().nonnegative(),
  commit_id: z.string().min(1),
});

// Keep a line intact so a continuation always starts at a real source line.
// Scan by offset to avoid allocating an array for every line of a large file.
export function fileExcerpt(
  response: { file: unknown; baseUrl: string },
  params: { projectPath: string; filePath: string; ref: string; startLine: number; lineCount: number },
) {
  const file = fileSchema.parse(response.file);
  const bytes = Buffer.from(file.content, 'base64');
  if (bytes.length !== file.size) throw new Error('Incomplete GitLab file content');
  if (bytes.includes(0) || !isUtf8(bytes)) throw new Error('Line reads require UTF-8 text files');
  const source = bytes.toString('utf8');
  const { projectPath, filePath, ref, startLine, lineCount } = params;
  let offset = 0;
  for (let line = 1; line < startLine; line++) {
    const newline = source.indexOf('\n', offset);
    if (newline === -1) throw new Error('startLine is beyond the end of the file');
    offset = newline + 1;
  }
  if (offset === source.length && startLine > 1) throw new Error('startLine is beyond the end of the file');
  const lines: string[] = [];
  let size = 0;
  while (offset < source.length && lines.length < lineCount) {
    const newline = source.indexOf('\n', offset);
    const end = newline === -1 ? source.length : newline;
    const line = source.slice(offset, end).replace(/\r$/, '');
    size += Buffer.byteLength(line) + (lines.length ? 1 : 0);
    if (size > 32768) {
      if (!lines.length) throw new Error('Source line exceeds the 32 KiB excerpt limit');
      break;
    }
    lines.push(line);
    offset = end + 1;
  }

  const endLine = startLine + lines.length - 1;
  const encodePath = (value: string) => value.split('/').map(encodeURIComponent).join('/');
  const url = new URL(response.baseUrl);
  url.username = url.password = url.search = url.hash = '';
  url.pathname = url.pathname.replace(/\/+$/, '') + '/' + encodePath(projectPath)
    + '/-/blob/' + encodeURIComponent(file.commit_id) + '/' + encodePath(filePath);
  if (lines.length) url.hash = 'L' + startLine + (endLine > startLine ? '-' + endLine : '');
  return {
    projectPath, filePath, ref, commitId: file.commit_id, webUrl: url.href,
    startLine, endLine, content: lines.join('\n'),
    nextStartLine: offset < source.length ? endLine + 1 : null,
  };
}
