"""Train a bilingual intent backoff. Inference requires only Python stdlib."""
from pathlib import Path
import gzip
import json
from sklearn.feature_extraction.text import TfidfVectorizer
from sklearn.svm import LinearSVC
from sklearn.model_selection import GroupKFold, cross_val_score
from sklearn.pipeline import make_pipeline

# One group per trigger. No benchmark files or users' workspace data are read.
triggers = {
    "build": ["写一个","搭个","从头开发","帮忙写个","创建","新建","生成","从零做","做一款","设计并实现","build","make me","create","write a","implement","scaffold","develop a","generate"],
    "iterate": ["加个","加上","新增","调整","完善","优化","改成","重命名","扩展","改进","调大","换成","更新","add","improve","polish","tweak","update","rename","extend","redesign","refactor"],
    "debug": ["排查","解决","修好","修复","调试","定位并处理","解决报错","消除异常","诊断故障","改掉","debug","fix","troubleshoot","resolve","repair","investigate failing","diagnose","fix broken"],
    "inspect": ["检查","验收","只读分析","审查","评审","审阅","安全审计","只列出","看看","找出风险","过一遍","review","audit","check","look over","inspect","report issues in","assess"],
    "migration": ["迁移","迁往","迁到","迁出","搬迁","移植","升级数据架构","切换存储引擎","替换数据库","migrate","port the","move the","transfer data from","database migration","transition from","replatform"],
    "explain": ["讲讲","讲解","解释","为什么","说明","什么是","怎么工作","如何理解","原理","介绍","explain","what does","how does","describe","what is","walk me through","why is","how do"],
}
objects = [
    ["消息框","音频工具","索引器","文档模块","会员中心","日历","消息推送","图片组件","页面","支付队列","用户中心","配置","命令行程序","编辑器","附件管理","书签"],
    ["the dashboard","file manager","image upload","report generator","queue","the UI","session module","tokenizer","login handler","cache","document editor","widget","API client","the proxy","data layer","an adapter"],
]


# Distinct task roles, independent of vendor and of the permission classifier.
# Split by action phrase, not by interchangeable subjects.
roles = {
    "ideas": ["有哪些思路","给点灵感","有哪些方向","思考几种可能","提供不同选项","列几种做法","有什么选择","对比不同做法","有哪些替代办法","规划一下","给几个备选","有哪些路线","比较利弊","给我点子","列出几条路线","想几种办法","帮忙出主意","设计几套方案","有什么好办法","出几个点子","compare options for","suggest alternatives for","explore options for","brainstorm","weigh alternatives for","propose approaches to","give me ideas for","list possible approaches for"],
    "review": ["找出潜在风险","看看有什么漏洞","找一下隐患","有无安全隐患","有没有遗漏","帮我把把关","看看哪里不对","挑挑毛病","看下有什么问题","过一遍","有没有坑","核对一下","确认是否符合要求","找出薄弱环节","看下有没有风险","帮我挑刺","看看哪里有问题","有哪些潜在问题","排查潜在缺陷","代码审查","find flaws in","look for bugs in","spot problems in","check for risks in","inspect","audit","look over","point out issues in"],
    "small": ["改个标题","调一下字重","换个字体","调整行高","修一下拼写","改个名字","改几个字","加个空格","统一缩进","改下措辞","调整留白","优化提示语","调大字体","换个配色","改下标题","换个名称","删掉多余空行","改一下标点","微调布局","修正文案","tweak the label on","adjust the font of","change font size in","tidy whitespace in","reword the title of","change the spacing of","correct spelling in","fix a typo in"],
    "build": ["增加功能","做一个","落地","开发","从头搭建","扩展","修改逻辑","重写","处理错误","解决崩溃","接通","实现功能","补上测试","修好","优化性能","接入","调整流程","封装","搭个","加上","implement","build","create","repair","fix the logic of","rewrite","optimize","integrate"],
}


def fit(stems_by_label):

    x,y,groups=[],[],[]
    for label, stems in stems_by_label.items():
        for stem in stems:
            en = stem.isascii()
            for j,obj in enumerate(objects[en]):
                if en:
                    text = ["","Please ","Could you ","Help me "][j%4]+stem+" "+obj
                else:
                    text = ["","请","麻烦","帮我"][j%4]+stem+obj
                x.append(text)
                y.append(label)
                groups.append(stem)
    clf=make_pipeline(TfidfVectorizer(analyzer="char",ngram_range=(1,4),min_df=3,sublinear_tf=False),
                      LinearSVC(C=2,random_state=42))
    scores=cross_val_score(clf,x,y,groups=groups,cv=GroupKFold(5),scoring="f1_macro")
    clf.fit(x,y)
    vec, svm=clf.steps[0][1],clf.steps[1][1]
    features={}
    for i,token in enumerate(vec.get_feature_names_out()):
        features[token]=[round(vec.idf_[i],6),*[round(v,6) for v in svm.coef_[:,i]]]
    model=dict(classes=svm.classes_.tolist(),bias=svm.intercept_.tolist(),features=features)
    print(json.dumps(dict(examples=len(y),triggers=len(set(groups)),features=len(features),
                          group_cv_macro_f1=round(scores.mean(),4),folds=scores.round(4).tolist())))
    return model


def train():
    model=fit(triggers)
    model["roles"]=fit(roles)
    dest=Path(__file__).resolve().parents[1]/"intent_weights.json.gz"
    dest.write_bytes(gzip.compress(json.dumps(model,ensure_ascii=False,separators=(",",":")).encode(),mtime=0))


if __name__=="__main__":
    train()
