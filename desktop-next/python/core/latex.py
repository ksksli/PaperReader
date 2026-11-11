"""Conservative Unicode-to-LaTeX symbol conversion, not formula recognition.

Ported verbatim from the legacy Qt client (``desktop/latex.py``): superscripts,
subscripts, a few square-root forms, a Greek/operator/blackboard symbol table,
and the rule that appends a space after a symbol ending in a letter when the
next source character is also a letter.  It is intentionally small: no
formula parsing, no layout inference.
"""
import re

SYMBOLS = dict(zip('αβγδεζηθικλμνξπρστυφχψωΓΔΘΛΞΠΣΥΦΨΩ',
    [chr(92)+name for name in ('alpha','beta','gamma','delta','epsilon','zeta','eta','theta','iota','kappa',
      'lambda','mu','nu','xi','pi','rho','sigma','tau','upsilon','phi','chi','psi','omega',
      'Gamma','Delta','Theta','Lambda','Xi','Pi','Sigma','Upsilon','Phi','Psi','Omega')]))
SYMBOLS.update({'∑':r'\sum','∏':r'\prod','∫':r'\int','∮':r'\oint','∂':r'\partial','∇':r'\nabla',
    '∞':r'\infty','≤':r'\leq','≥':r'\geq','≠':r'\neq','≈':r'\approx','≡':r'\equiv','±':r'\pm',
    '×':r'\times','·':r'\cdot','⋅':r'\cdot','→':r'\to','←':r'\leftarrow','↔':r'\leftrightarrow',
    '∈':r'\in','∉':r'\notin','⊂':r'\subset','⊆':r'\subseteq','∪':r'\cup','∩':r'\cap',
    'ℝ':r'\mathbb{R}','ℤ':r'\mathbb{Z}','ℕ':r'\mathbb{N}','ℂ':r'\mathbb{C}','ℚ':r'\mathbb{Q}'})
SUPER = dict(zip('⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻⁼⁽⁾ⁿⁱ','0123456789+-=()ni'))
SUB = dict(zip('₀₁₂₃₄₅₆₇₈₉₊₋₌₍₎','0123456789+-=()'))


def to_latex(text):
    text = re.sub('[' + ''.join(SUPER) + ']+', lambda m: '^{' + ''.join(SUPER[c] for c in m[0]) + '}', text)
    text = re.sub('[' + ''.join(SUB) + ']+', lambda m: '_{' + ''.join(SUB[c] for c in m[0]) + '}', text)
    text = re.sub(r'√\(([^()\n]+)\)', lambda m: r'\sqrt{' + m[1] + '}', text)
    text = re.sub(r'√([A-Za-z0-9α-ω]+)', lambda m: r'\sqrt{' + m[1] + '}', text)
    text = text.replace('√', r'\sqrt{}')
    result = []
    for index, char in enumerate(text):
        token = SYMBOLS.get(char, char)
        if char in SYMBOLS and token[-1].isalpha() and index + 1 < len(text) and text[index + 1].isalpha():
            token += ' '
        result.append(token)
    return ''.join(result)
