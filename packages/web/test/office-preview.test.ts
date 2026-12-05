// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';
import { zipSync, strToU8 } from 'fflate';
import { officePreview } from '../src/office-preview';
const zip = (files: Record<string,string>) => zipSync(Object.fromEntries(Object.entries(files).map(([k,v]) => [k,strToU8(v)])));
describe('read-only Office previews', () => {
  it('renders DOCX paragraphs as literal text without executing markup', () => {
    const node = officePreview(zip({'word/document.xml':'<w:document xmlns:w="w"><w:p><w:r><w:t>&lt;script&gt;hello&lt;/script&gt;</w:t></w:r></w:p></w:document>'}), 'report.docx');
    expect(node.textContent).toContain('<script>hello</script>'); expect(node.querySelector('script')).toBeNull();
  });
  it('resolves workbook names, shared strings and citation ranges', () => {
    const node = officePreview(zip({
      'xl/workbook.xml':'<workbook xmlns:r="r"><sheets><sheet name="Доходы" sheetId="1" r:id="rId1"/></sheets></workbook>',
      'xl/_rels/workbook.xml.rels':'<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>',
      'xl/sharedStrings.xml':'<sst><si><t>Revenue</t></si></sst>',
      'xl/worksheets/sheet1.xml':'<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1"><v>42</v></c></row></sheetData></worksheet>',
    }), 'report.xlsx', {sheet:'Доходы',range:'B1'});
    expect(node.textContent).toContain('Revenue'); expect(node.querySelector('[data-cell="B1"]')?.textContent).toBe('42');
    expect(node.querySelector('.is-cited')?.textContent).toBe('42');
  });
  it('orders PPTX slides numerically and rejects entity documents', () => {
    const node = officePreview(zip({'ppt/slides/slide10.xml':'<p:sld xmlns:p="p" xmlns:a="a"><a:t>Ten</a:t></p:sld>', 'ppt/slides/slide2.xml':'<p:sld xmlns:p="p" xmlns:a="a"><a:t>Two</a:t></p:sld>'}), 'slides.pptx');
    expect(node.textContent!.indexOf('Two')).toBeLessThan(node.textContent!.indexOf('Ten'));
    expect(() => officePreview(zip({'word/document.xml':'<!DOCTYPE x [<!ENTITY ex SYSTEM "file:///etc/passwd">]><x>&ex;</x>'}), 'x.docx')).toThrow();
  });
  it('rejects excessive expansion before decoding', () => {
    const bytes = zipSync({'word/document.xml':new Uint8Array(9*1024*1024)});
    expect(() => officePreview(bytes,'x.docx')).toThrow();
  });
  it('bounds actual output even when both ZIP sizes understate stored content', () => {
    const bytes = zipSync({'word/document.xml':strToU8('<doc>'+ 'x'.repeat(9*1024*1024)+'</doc>')},{level:0});
    const view = new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
    view.setUint32(22,16,true);
    for(let i=bytes.length-46;i>=0;i--)if(view.getUint32(i,true)===0x02014b50){view.setUint32(i+24,16,true);break;}
    expect(()=>officePreview(bytes,'x.docx')).toThrow();
  });
});
