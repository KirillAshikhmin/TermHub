// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { safeGeneratedSvg } from '../src/rich-renderers';
describe('generated diagram output',()=>{
  it('preserves diagram presentation while removing executable and external resources',async()=>{
    const svg=await safeGeneratedSvg('<svg xmlns="http://www.w3.org/2000/svg"><style>#test rect{fill:#eee;stroke:#777}#test text{fill:#222}</style><g id="test"><rect width="10" height="10"/><text>Readable</text></g><script>alert(1)</script><image href="https://example.org/x"/><a href="javascript:alert(1)">x</a><path style="fill:url(https://example.org/x)"/></svg>');
    expect(svg.querySelector('script,image,a')).toBeNull();
    expect(svg.querySelector('rect')?.getAttribute('style')).toContain('fill');
    expect(svg.querySelector('text')?.textContent).toBe('Readable');expect(svg.querySelector('path')?.getAttribute('style')??'').not.toContain('https:');
  });
});
