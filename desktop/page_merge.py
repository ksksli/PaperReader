"""Merge selected translated pages without rasterizing or changing old files."""
from pathlib import Path


def merge_pages(source, previous, fresh, page_spec, destination):
    import pymupdf
    with pymupdf.open(source) as original, pymupdf.open(previous) as old, pymupdf.open(fresh) as new:
        count = len(original)
        if len(old) != count or len(new) != count:
            raise ValueError("原文与译文页数不一致，无法安全合并；旧译文已保留。")
        selected = set()
        for part in page_spec.split(','):
            bounds = part.strip().split('-')
            if len(bounds) not in (1, 2):
                raise ValueError("无效的翻译页码。")
            start, end = int(bounds[0]), int(bounds[-1])
            if not 1 <= start <= end <= count:
                raise ValueError("翻译页码超出原文范围。")
            selected.update(range(start - 1, end))
        with pymupdf.open() as output:
            # Copy contiguous groups to preserve text, vectors and intra-group links.
            start = 0
            while start < count:
                use_new = start in selected
                end = start
                while end + 1 < count and ((end + 1 in selected) == use_new):
                    end += 1
                output.insert_pdf(new if use_new else old, from_page=start, to_page=end)
                start = end + 1
            output.set_metadata(old.metadata)
            output.set_toc(original.get_toc())
            output.save(str(destination), garbage=3, deflate=True)
    return str(Path(destination))
