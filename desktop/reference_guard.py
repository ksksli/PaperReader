"""Desktop-only bibliography boundary; never changes the upstream engine.

Only selectable, standalone section headings are recognized. Conservative
regions also protect the right column when references begin in the left one.
Later pages (including appendices) remain original.
"""
from pathlib import Path
import re

HEADING = re.compile(r'^(?:(?:\d+(?:\.\d+)*|[IVX]+)[.\s:、]*)?'
                     r'(?:references|bibliography|works\s+cited|参考文献)\s*[:：]?$', re.I)
SYSTEM_PROMPT = (
    'You are a scientific paper translation engine. Follow the supplied target language and '
    'output schema exactly. Preserve every formula, citation marker, placeholder and markup token. '
    'Do not add explanations or reasoning. Bibliographic entries must remain verbatim in their '
    'original language. If the supplied segment contains a References, Bibliography, Works Cited '
    'or 参考文献 section heading, translate only text preceding that heading, and copy the heading '
    'and everything following it unchanged. Never translate bibliographic titles, author names, '
    'venues, years, DOIs or URLs inside reference entries.'
)


def prepare(source, directory):
    import pymupdf as fitz
    with fitz.open(source) as document:
        for index, page in enumerate(document):
            if page.rotation:
                # Rotated extraction coordinates need a separate validated path.
                continue
            lines = []
            for block in page.get_text('dict')['blocks']:
                for line in block.get('lines', []):
                    text = ''.join(span['text'] for span in line.get('spans', [])).strip()
                    lines.append((text, line['bbox']))
            # A table of contents must not truncate the actual paper.
            if any(text.casefold() in ('contents', 'table of contents') for text, _ in lines):
                continue
            matches = [box for text, box in lines if HEADING.fullmatch(text)]
            if not matches:
                continue
            y = max(0, min(box[1] for box in matches) - 1)
            heading = min(matches, key=lambda box:box[1])
            width, height = page.rect.width, page.rect.height
            middle = width / 2
            interior = [box for text, box in lines if text and height*.06 < box[1] < height*.94]
            two_columns = (any(box[0] >= middle for box in interior) and
                           any(box[2] <= middle+10 for box in interior))
            # In column reading order, references starting in the left column
            # can continue at the TOP of the right column on this same page.
            left_heading = two_columns and heading[0] < middle
            regions = ([(0,y,middle,height),(middle,0,width,height)] if left_heading
                       else [(0,y,width,height)])
            translated_top = (0,0,middle if left_heading else width,y)
            body_on_boundary = any(text and height*.06 < box[1] and box[3] <= y
                                   and (not left_heading or box[2] <= middle) for text, box in lines)
            has_body = body_on_boundary or any(document[n].get_text().strip() for n in range(index))
            boundary = {'page': index, 'y': y, 'pages': len(document), 'has_body': bool(has_body),
                        'regions': regions, 'translated_top': translated_top,
                        'keep_boundary_whole':not body_on_boundary}
            if not has_body:
                return str(source), boundary
            prefix = fitz.open()
            try:
                prefix.insert_pdf(document, from_page=0, to_page=index if body_on_boundary else index-1)
                if body_on_boundary:
                    last = prefix[-1]
                    for region in regions:
                        last.add_redact_annot(fitz.Rect(region), fill=(1, 1, 1))
                    # Keep crossing figures intact above the protected band.
                    last.apply_redactions(images=0, graphics=0)
                path = Path(directory) / 'body-input.pdf'
                prefix.save(path)
            finally:
                prefix.close()
            return str(path), boundary
    return str(source), None


def restore(source, translated, boundary, destination):
    if not boundary:
        return str(translated)
    import pymupdf as fitz
    with fitz.open(source) as original, fitz.open(translated) as body, fitz.open() as output:
        index, y = boundary['page'], boundary['y']
        whole = boundary.get('keep_boundary_whole',False)
        if len(body) != index + (0 if whole else 1):
            raise ValueError('正文译文页数发生变化，已停止合并以避免错误页映射。')
        if index:
            output.insert_pdf(body, from_page=0, to_page=index - 1)
        if whole:
            output.insert_pdf(original,from_page=index)
            output.set_metadata(original.metadata);output.set_toc(original.get_toc())
            output.save(destination,garbage=3,deflate=True)
            return str(destination)
        rect = original[index].rect
        page = output.new_page(width=rect.width, height=rect.height)
        if y > 0:
            top = fitz.Rect(boundary['translated_top'])
            page.show_pdf_page(top, body, index, clip=top)
        for region in boundary['regions']:
            protected = fitz.Rect(region)
            page.show_pdf_page(protected, original, index, clip=protected)
        if index + 1 < len(original):
            output.insert_pdf(original, from_page=index + 1)
        output.set_metadata(original.metadata)
        output.set_toc(original.get_toc())
        output.save(destination, garbage=3, deflate=True)
    return str(destination)
