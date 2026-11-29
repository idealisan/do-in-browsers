import fs from 'node:fs';

const html = fs.readFileSync('index.html', 'utf8');
const source = fs.readFileSync('src/main.ts', 'utf8');

const htmlIds = new Set([...html.matchAll(/id="([^"]+)"/g)].map((match) => match[1]));
const referencedIds = new Set(
  [...source.matchAll(/el<[^>]+>\('([^']+)'\)/g)].map((match) => match[1])
);

const missing = [...referencedIds].filter((id) => !htmlIds.has(id));
if (missing.length > 0) {
  console.error('src/main.ts 引用了 index.html 中不存在的元素：', missing.join(', '));
  process.exit(1);
}

console.log(`DOM 检查通过：${referencedIds.size} 个引用均有对应元素`);
