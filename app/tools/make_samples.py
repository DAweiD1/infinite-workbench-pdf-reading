#!/usr/bin/env python3
"""Generate two demo PDFs (English original + Chinese translation) for v0.1 smoke tests."""
import sys, os
sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..', '.pydeps'))

from reportlab.lib.pagesizes import A4
from reportlab.lib.styles import getSampleStyleSheet, ParagraphStyle
from reportlab.lib.units import mm
from reportlab.lib import colors
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.cidfonts import UnicodeCIDFont
from reportlab.platypus import SimpleDocTemplate, Paragraph, Spacer, ListItem, ListFlowable

pdfmetrics.registerFont(UnicodeCIDFont('STSong-Light'))

OUT = os.path.join(os.path.dirname(__file__), '..', 'samples')
os.makedirs(OUT, exist_ok=True)

EN_SECTIONS = [
    ("Q1 Valuation", [
        "You mentioned that the deal values the combined company at 11.5x 2026 EBITDA on a pre-synergy basis, which looks expensive compared to peers. Why do you think Paramount still proceeded with the deal at this price?",
        "Suggested answer: Paramount is betting heavily on the $6 billion in cost synergies. Management claims that once those synergies are fully realized, the multiple drops to around 7.5x, which would look more reasonable versus peers like Disney and Netflix.",
        "In other words, the current high valuation is only acceptable if the synergies are delivered, and execution of the cost savings is successful. Without them, the deal looks overpriced.",
        "Follow-up: how would you stress-test the synergy assumption? Start with the cost base, isolate the overlapping functions, and only then apply a reasonable run-rate saving ratio. A 60% realization would still leave the multiple above 9x.",
    ]),
    ("Q2 Business Quality", [
        "How would you characterize Paramount's core assets? The studio, the streaming platform, and the cable networks have very different economics, so summing them into one multiple hides a lot.",
        "A practical framework is to value each segment on its own: studio assets at a content-library multiple, streaming at an EV/subscriber or EV/revenue multiple, and cable networks at a declining-cash-flow multiple.",
        "This matters because the consolidated 11.5x can look justified on blended numbers while one segment is effectively being subsidized by another.",
    ]),
    ("Q3 Synergy Details", [
        "Where exactly do the $6 billion of synergies come from? Typically three buckets: headcount and overhead, content and marketing spend, and technology or distribution contracts.",
        "The first bucket is the most credible and the fastest to land. The second is the largest but also the most fragile, because cutting content spend can hurt the streaming growth story.",
        "A good interview answer separates run-rate savings from one-time costs to achieve them, and shows the net present value rather than only the annual number.",
    ]),
    ("Q4 Risk Checklist", [
        "Integration risk: two content organizations with different cultures and different greenlight processes rarely merge cleanly in year one.",
        "Regulatory risk: the deal still needs clearance in several markets, and behavioral remedies can reduce the synergies the model depends on.",
        "Balance sheet risk: the leverage taken on to fund the deal limits the ability to absorb a downturn in advertising.",
    ]),
    ("Q5 What to Watch", [
        "Track three numbers each quarter: streaming subscriber net adds, adjusted EBITDA margin, and the synergy run-rate disclosed by management.",
        "If subscriber growth stalls while the synergy number keeps sliding to the right, the original underwriting thesis is broken regardless of what the multiple says.",
    ]),
    ("Appendix: Quick Numbers", [
        "Deal value: 11.5x 2026E EBITDA pre-synergies. Post-synergy: ~7.5x. Peer range: 8x to 10x. Synergy target: $6.0bn run-rate.",
        "Sensitivity: every $1bn of missed synergies adds roughly 0.6x to the effective multiple. A 50% miss takes the deal back above 9.5x.",
        "These are round numbers for practice purposes, not investment advice.",
    ]),
    ("Q6 Peer Comparison", [
        "Put the deal next to three peers: a pure-play studio, a scaled streamer, and a cable-heavy conglomerate. Each trades at a different multiple for a reason, and blending them is how bankers make a deal look fair.",
        "The cleanest comparison is EV/EBITDA less capex, because content spend is the real capital intensity in this sector. On that basis the gap to peers narrows but does not close.",
        "A good answer names the two assumptions that matter: the terminal growth rate for cable, and the subscriber ceiling for streaming.",
    ]),
    ("Q7 Deal Structure", [
        "Cash versus stock matters for the underwriting: an all-cash deal transfers all synergy risk to the acquirer, while stock consideration shares the upside and the risk with target holders.",
        "Watch the collar and the financing commitment. A bridge loan that has to be refinanced in a weak credit market can turn a good industrial deal into a balance-sheet problem.",
        "Also check the reverse termination fee. It tells you how confident the buyer is about clearing regulatory review.",
    ]),
    ("Appendix A: Modeling Notes", [
        "Build the model in three layers: standalone segments, synergy bridge, and financing. Keep each layer on its own tab so the interview panel can follow the logic.",
        "The synergy bridge should show year 1 to year 3 phasing, one-time costs, and the steady-state run-rate. Discount it at the acquirer's cost of capital, not the target's.",
        "Sanity check: if the synergy NPV explains more than 40% of the premium, the deal is really a cost-cutting story rather than a growth story.",
    ]),
    ("Appendix B: Glossary", [
        "EV: enterprise value, market cap plus net debt. EBITDA: earnings before interest, taxes, depreciation and amortization. Run-rate: the annualized value of a saving once fully implemented.",
        "DocMDP: a PDF certification permission that restricts how a signed document may be modified. Not relevant to the deal, but useful to remember when annotating research files.",
    ]),
]

ZH_SECTIONS = [
    ("问题 1：估值", [
        "你提到这笔交易在未计入协同效应（pre-synergy）的基础上，对合并后公司的估值为 2026 年 EBITDA 的 11.5 倍，对比同业来看偏贵。你认为派拉蒙为什么仍然愿意以这个价格推进交易？",
        "参考答案：派拉蒙把重点押注在 60 亿美元的成本协同效应上。管理层声称，一旦这些协同效应完全兑现，估值倍数会降到 7.5 倍左右，届时相对迪士尼、奈飞等可比公司就显得合理了。",
        "换句话说，当前的高估值只有在协同效应被兑现、成本节约执行成功的前提下才成立。没有协同效应，这笔交易就是买贵了。",
        "追问：你会如何压力测试协同效应的假设？先看成本基数，拆出重叠的职能，再套用合理的稳态节约率。即使只兑现 60%，估值倍数仍在 9 倍以上。",
    ]),
    ("问题 2：业务质量", [
        "你会如何描述派拉蒙的核心资产？制片厂、流媒体平台和有线电视网络的经济特征差异很大，把它们加总成一个倍数会掩盖很多信息。",
        "一个实用的框架是分部估值：制片厂按内容库倍数，流媒体按 EV/订阅用户或 EV/收入，有线电视网络按衰退现金流的倍数。",
        "这很重要，因为合并后的 11.5 倍在混合口径下看似合理，实际上可能是某个板块在被另一个板块补贴。",
    ]),
    ("问题 3：协同效应拆解", [
        "60 亿美元的协同效应究竟来自哪里？通常有三块：人员与管理费用、内容与营销开支、技术与分发合同。",
        "第一块最可信、落地也最快；第二块金额最大但最脆弱，因为削减内容开支可能伤害流媒体的增长故事。",
        "好的面试回答会把稳态节约和一次性整合成本分开，并给出净现值，而不是只报一个年度数字。",
    ]),
    ("问题 4：风险清单", [
        "整合风险：两个内容组织文化不同、立项流程不同，第一年很难干净地合并。",
        "监管风险：交易仍需在多个市场获得批准，行为性救济可能削弱模型所依赖的协同效应。",
        "资产负债表风险：为交易加杠杆会限制公司吸收广告下行周期冲击的能力。",
    ]),
    ("问题 5：重点跟踪指标", [
        "每季度跟踪三个数字：流媒体订阅净增、调整后 EBITDA 利润率、管理层披露的协同效应年化进度。",
        "如果订阅增长停滞、协同数字却不断后移，无论倍数看起来如何，最初的投资逻辑都已经破了。",
    ]),
    ("附：关键数字", [
        "交易估值：协同前 2026 年预期 EBITDA 的 11.5 倍；协同后约 7.5 倍；同业区间 8 到 10 倍；协同目标 60 亿美元（年化）。",
        "敏感性：协同效应每少 10 亿美元，有效倍数大约上升 0.6 倍；少兑现 50%，倍数回到 9.5 倍以上。",
        "以上为练习用约数，不构成投资建议。",
    ]),
    ("问题 6：同业对比", [
        "把这笔交易放到三个同业旁边看：纯内容制片厂、规模化流媒体、以及有线电视为主的重资产集团。它们各自倍数不同是有原因的，混在一起算正是投行让交易看起来公平的手法。",
        "最干净的比较口径是 EV/EBITDA 再减去资本开支，因为内容投入才是这个行业真正的资本强度。按这个口径，与同业的差距会收窄，但不会消失。",
        "好的回答会点出两个关键假设：有线电视的永续增长率，以及流媒体的订阅用户天花板。",
    ]),
    ("问题 7：交易结构", [
        "现金对价还是股票对价，直接决定风险归属：全现金把协同效应的风险全部转移给收购方，股票对价则让目标公司股东一起分享上行和风险。",
        "要关注价格调整机制（collar）和融资承诺。如果过桥贷款需要在疲弱的信贷市场再融资，一笔好的产业交易可能变成资产负债表问题。",
        "还要看反向分手费，它反映买方对通过监管审查的把握。",
    ]),
    ("附录 A：建模笔记", [
        "模型分三层搭：独立分部、协同效应桥、融资结构。每层单独一个页签，方便面试官跟着你的逻辑走。",
        "协同效应桥要展示第一年到第三年的节奏、一次性成本和稳态年化值。折现要用收购方的资本成本，而不是目标公司的。",
        "合理性检验：如果协同效应的净现值解释了超过 40% 的溢价，这笔交易本质上是一个降本故事，而不是增长故事。",
    ]),
    ("附录 B：术语表", [
        "EV：企业价值，等于市值加净负债。EBITDA：息税折旧摊销前利润。Run-rate：一项节约完全落地后的年化值。",
        "DocMDP：PDF 的一种认证权限，限制已签名文档可以被如何修改。与这笔交易无关，但在给研报做标注时会用到。",
    ]),
]


def build(path, title, sections, font_name):
    styles = getSampleStyleSheet()
    h = ParagraphStyle('H', parent=styles['Heading1'], fontName=font_name, fontSize=17, leading=24,
                       spaceBefore=6, spaceAfter=10, textColor=colors.HexColor('#111827'))
    body = ParagraphStyle('B', parent=styles['BodyText'], fontName=font_name, fontSize=10.5, leading=17,
                          spaceAfter=9, textColor=colors.HexColor('#1f2937'))
    small = ParagraphStyle('S', parent=body, fontSize=8.5, leading=13, textColor=colors.HexColor('#6b7280'))
    doc = SimpleDocTemplate(path, pagesize=A4,
                            leftMargin=20 * mm, rightMargin=20 * mm,
                            topMargin=18 * mm, bottomMargin=18 * mm,
                            title=title, author='Canvas PDF Workbench')
    story = []
    for sec_title, paras in sections:
        story.append(Paragraph(sec_title, h))
        for p in paras:
            story.append(Paragraph(p, body))
        story.append(Spacer(1, 4 * mm))
    story.append(Paragraph('Demo document generated for the Canvas PDF Workbench v0.1 prototype.', small))
    doc.build(story)
    print('wrote', path)


def build_stress(path, pages=30):
    """30 页、每页带图表的压力测试文档。"""
    from reportlab.platypus import Image as RLImage, PageBreak
    from PIL import Image as PILImage
    import io as _io

    styles = getSampleStyleSheet()
    h = ParagraphStyle('SH', parent=styles['Heading2'], fontName='Helvetica-Bold', fontSize=13,
                       leading=18, spaceBefore=4, spaceAfter=8, textColor=colors.HexColor('#111827'))
    body = ParagraphStyle('SB', parent=styles['BodyText'], fontName='Helvetica', fontSize=9,
                          leading=13, spaceAfter=6, textColor=colors.HexColor('#1f2937'))

    # 生成一张渐变图表作为每页的图片
    img = PILImage.new('RGB', (900, 420), '#ffffff')
    px = img.load()
    for y in range(420):
        for x in range(900):
            px[x, y] = (230 - int(60 * y / 420), 238 - int(40 * x / 900), 248 - int(30 * y / 420))
    chart_path = os.path.join(OUT, '_stress-chart.png')
    img.save(chart_path)

    doc = SimpleDocTemplate(path, pagesize=A4,
                            leftMargin=18 * mm, rightMargin=18 * mm,
                            topMargin=16 * mm, bottomMargin=16 * mm,
                            title='Stress Test Document')
    story = []
    for i in range(1, pages + 1):
        story.append(Paragraph(f'Section {i}: Reading Load Test', h))
        for j in range(4):
            story.append(Paragraph(
                f'Paragraph {j + 1}. This page exists to stress the canvas PDF renderer with a realistic '
                f'amount of text, line wrapping, and one large colour chart. The quick brown fox jumps over '
                f'the lazy dog while the valuation model recalculates the synergy bridge for year three. '
                f'Numbers such as 11.5x, 7.5x, and $6.0bn appear here only to make the text layer dense '
                f'enough to be representative of a research report page.', body))
        story.append(RLImage(chart_path, width=160 * mm, height=75 * mm))
        if i < pages:
            story.append(PageBreak())
    doc.build(story)
    print('wrote', path)


build(os.path.join(OUT, 'sample-en.pdf'), 'Case Interview Prep - Media Deal', EN_SECTIONS, 'Helvetica')
build(os.path.join(OUT, 'sample-zh.pdf'), '案例面试准备 · 传媒并购', ZH_SECTIONS, 'STSong-Light')
build_stress(os.path.join(OUT, 'stress-30p.pdf'), pages=30)