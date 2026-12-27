"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { BookOpenText, ChevronLeft, ChevronRight, Code2, Highlighter, ImagePlus, Info, Palette, Trash2 } from "lucide-react";
import { ReadingSettingsSection } from "./reading-settings-section";
import { ContentDialog } from "@/components/ui/modal";
import { ColorInput, Select, Slider } from "@/components/ui/form";
import type { ReadingAnnotationFontFamilyId, ReadingAppearance, ReadingTextAlign } from "@/lib/reading-appearance";
import {
    READING_ANNOTATION_FONT_SIZE_MAX,
    READING_ANNOTATION_FONT_SIZE_MIN,
    READING_ANNOTATION_STYLE_DEFAULTS,
    READING_BG_BRIGHTNESS_MAX,
    READING_BG_BRIGHTNESS_MIN,
    READING_TEXT_ALIGN_OPTIONS,
    readingBackgroundOverlay,
    readingMarkColor,
    resolveReadingAnnotationFontFamily,
    resolveReadingFontFamily,
} from "@/lib/reading-appearance";
import CSSSchemeBar from "@/components/ui/css-scheme-picker";
import { READING_CSS_SCHEME_TARGET, loadReadingCustomCss } from "@/lib/reading-custom-css";
import { NightSideSwitch, NightSideTabs, useNightDraft } from "@/components/ui/night-side-tabs";
import { lookSetName, nightSlotKeys } from "@/lib/night-mode";
import { loadReadingLook, loadReadingLookBackground, type ReadingLook } from "@/lib/reading-look";
import { ReadingFontTier } from "./reading-font-tier";
import { useSheetDragClose } from "./reading-sheet-drag";
import { ReadingFontDiagnostics } from "./reading-font-diagnostics";

export type ReadingAppearanceSaveOptions = {
    backgroundFile: File | null;
    clearBackground: boolean;
    customFontFile: File | null;
    clearCustomFont: boolean;
    annotationFontFile: File | null;
    clearAnnotationFont: boolean;
    userAnnotationFontFile: File | null;
    clearUserAnnotationFont: boolean;
    /** 阅读 app 的自定义 CSS（和外观存在一起保存，空串表示清空） */
    customCss: string;
    /** 顶上切到某套搭配时改的那套文字颜色和背景；没改过不传 */
    readingLook?: { setId: string; look: ReadingLook; backgroundFile: File | null };
};

/** 已经加载好的三档自定义字体 family（形如 "XxxFont_123"），用来让预览行显示真实字体 */
export type ReadingLoadedFonts = {
    body?: string;
    annotation?: string;
    userAnnotation?: string;
};

type Props = {
    appearance: ReadingAppearance;
    backgroundUrl: string | null;
    loadedFonts: ReadingLoadedFonts;
    onClose: () => void;
    onSave: (appearance: ReadingAppearance, options: ReadingAppearanceSaveOptions) => Promise<void>;
};

export function ReadingAppearanceDialog({ appearance, backgroundUrl, loadedFonts, onClose, onSave }: Props) {
    const [draft, setDraft] = useState<ReadingAppearance>(appearance);
    const [backgroundFile, setBackgroundFile] = useState<File | null>(null);
    const [customFontFile, setCustomFontFile] = useState<File | null>(null);
    const [annotationFontFile, setAnnotationFontFile] = useState<File | null>(null);
    const [userAnnotationFontFile, setUserAnnotationFontFile] = useState<File | null>(null);
    const [clearBackground, setClearBackground] = useState(false);
    const [clearCustomFont, setClearCustomFont] = useState(false);
    const [clearAnnotationFont, setClearAnnotationFont] = useState(false);
    const [clearUserAnnotationFont, setClearUserAnnotationFont] = useState(false);
    const [saving, setSaving] = useState(false);
    const [previewUrl, setPreviewUrl] = useState<string | null>(backgroundUrl);
    const [customCssDraft, setCustomCssDraft] = useState(() => loadReadingCustomCss());
    // 顶上「日间模式 | 某套 ▾」：文字颜色、全屏背景、自定义 CSS 编辑的是哪一份
    const nightCss = useNightDraft(nightSlotKeys.reading);
    const onNight = nightCss.side === "night";
    const setName = lookSetName(nightCss.target);
    const cssEditing = onNight ? nightCss.draft : customCssDraft;
    const setCssEditing = onNight ? nightCss.setDraft : setCustomCssDraft;
    const fileRef = useRef<HTMLInputElement>(null);

    // 那套搭配的文字颜色和背景（右边换了一套就重新读）
    const [lookState, setLookState] = useState(() => ({ setId: nightCss.target, look: loadReadingLook(nightCss.target) ?? {}, file: null as File | null, touched: false }));
    let lookDraft = lookState;
    if (lookState.setId !== nightCss.target) {
        lookDraft = { setId: nightCss.target, look: loadReadingLook(nightCss.target) ?? {}, file: null, touched: false };
        setLookState(lookDraft);
    }
    /** 改那套的几项；值是 undefined 的那项回到跟随日间。file：那套换的新背景图 */
    const editLook = (patch: Partial<ReadingLook>, file?: File | null) => setLookState((prev) => ({
        ...prev,
        look: { ...prev.look, ...patch },
        file: file === undefined ? prev.file : file,
        touched: true,
    }));
    const [lookPreviewUrl, setLookPreviewUrl] = useState<string | null>(null);
    useEffect(() => {
        setLookPreviewUrl(null);
        let url: string | null = null;
        let cancelled = false;
        if (lookDraft.file) {
            url = URL.createObjectURL(lookDraft.file);
            setLookPreviewUrl(url);
        } else {
            void loadReadingLookBackground(lookDraft.look).then((blob) => {
                if (cancelled || !blob) return;
                url = URL.createObjectURL(blob);
                setLookPreviewUrl(url);
            });
        }
        return () => {
            cancelled = true;
            if (url) URL.revokeObjectURL(url);
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [lookDraft.file, lookDraft.look.background, lookDraft.look.backgroundAsset]);

    useEffect(() => {
        setDraft(appearance);
        setBackgroundFile(null);
        setCustomFontFile(null);
        setAnnotationFontFile(null);
        setUserAnnotationFontFile(null);
        setClearBackground(false);
        setClearCustomFont(false);
        setClearAnnotationFont(false);
        setClearUserAnnotationFont(false);
        setPreviewUrl(backgroundUrl);
    }, [appearance, backgroundUrl]);

    useEffect(() => {
        if (!backgroundFile) return;
        const url = URL.createObjectURL(backgroundFile);
        setPreviewUrl(url);
        return () => URL.revokeObjectURL(url);
    }, [backgroundFile]);

    const dayPreviewUrl = previewUrl && !clearBackground ? previewUrl : null;
    // 切到别的搭配时：那套单独一张 / 不要背景 / 跟随日间那张，亮度没单独调就跟日间
    const lookBackground = lookDraft.file ? "own" : lookDraft.look.background;
    const shownPreviewUrl = !onNight ? dayPreviewUrl : lookBackground === "own" ? lookPreviewUrl : lookBackground === "none" ? null : dayPreviewUrl;
    const shownBrightness = onNight ? (lookDraft.look.backgroundBrightness ?? draft.backgroundBrightness) : draft.backgroundBrightness;
    const hasPreview = Boolean(shownPreviewUrl);
    // 预览块用和正文一样的叠色方式，滑动条拖到哪里，这里就是那个效果
    const backgroundPreviewLayers = useMemo(() => {
        if (!shownPreviewUrl) return undefined;
        const overlay = readingBackgroundOverlay(shownBrightness);
        return overlay ? `${overlay}, url("${shownPreviewUrl}")` : `url("${shownPreviewUrl}")`;
    }, [shownBrightness, shownPreviewUrl]);
    const lookBackgroundSet = lookBackground !== undefined || lookDraft.look.backgroundBrightness !== undefined;
    const backgroundHint = lookBackground === "own"
        ? `这是${setName}单独一张。`
        : lookBackground === "none"
            ? `${setName}不用背景图。`
            : `${setName}现在跟随日间${lookDraft.look.backgroundBrightness !== undefined ? "的图，亮度单独调过" : ""}。换一张就是${setName}单独一张。`;

    // 预览的回退链和 CSS 里那条完全一致：我的批注 → TA的批注 → 正文 → App 字体。
    const bodyCss = useMemo(
        () => resolveReadingFontFamily(draft.fontFamily, clearCustomFont ? undefined : loadedFonts.body),
        [draft.fontFamily, clearCustomFont, loadedFonts.body],
    );
    const annotationCss = useMemo(
        () => resolveReadingAnnotationFontFamily(
            draft.annotationFontFamily,
            clearAnnotationFont ? undefined : loadedFonts.annotation,
        ) || bodyCss,
        [draft.annotationFontFamily, clearAnnotationFont, loadedFonts.annotation, bodyCss],
    );

    const handleSave = async () => {
        try {
            setSaving(true);
            await onSave(draft, {
                backgroundFile,
                clearBackground,
                customFontFile,
                clearCustomFont,
                annotationFontFile,
                clearAnnotationFont,
                userAnnotationFontFile,
                clearUserAnnotationFont,
                customCss: customCssDraft,
                readingLook: lookDraft.touched ? { setId: lookDraft.setId, look: lookDraft.look, backgroundFile: lookDraft.file } : undefined,
            });
            nightCss.commit();
            onClose();
        } catch (err) {
            alert(err instanceof Error ? err.message : "阅读外观保存失败");
        } finally {
            setSaving(false);
        }
    };

    /** 阅读外观的分层：null = 列表页，其余是三个子页 */
    type AppearanceSection = "basics" | "annotation" | "css";
    const [section, setSection] = useState<AppearanceSection | null>(null);
    /** 顶上「各套搭配」的说明：本来是行内小字，收进「i」按钮里点开看 */
    const [lookInfoOpen, setLookInfoOpen] = useState(false);
    const handleBack = () => {
        if (saving) return;
        if (section) setSection(null);
        else onClose();
    };

    /** 整页下滑收起：从标题栏往下拖就关掉整页（保存中不给关，和返回键一致） */
    const pageRef = useRef<HTMLDivElement | null>(null);
    const sheetDrag = useSheetDragClose(() => pageRef.current, () => { if (!saving) onClose(); });

    return (
        <div ref={pageRef} className="reading-app-surface reading-settings-page reading-appearance-page" data-look-night={onNight ? "true" : undefined}>
            <header className="reading-settings-page-header" {...sheetDrag}>
                <button
                    type="button"
                    className="page-back-btn reading-settings-page-back"
                    onClick={handleBack}
                    aria-label={section ? "返回上一级" : "关闭"}
                >
                    <ChevronLeft size={20} strokeWidth={2} />
                </button>
                <span className="reading-settings-page-title">
                    {section === "basics" ? "基础样式" : section === "annotation" ? "批注样式" : section === "css" ? "自定义 CSS" : "阅读外观"}
                </span>
                <button
                    type="button"
                    className="reading-appearance-save"
                    onClick={() => { if (!saving) void handleSave(); }}
                    disabled={saving}
                >
                    {saving ? "保存中…" : "保存"}
                </button>
            </header>
            <div className="reading-settings-page-body">
                <div className="night-side reading-look-side reading-appearance-night">
                    <NightSideSwitch
                        side={nightCss.side}
                        onChange={nightCss.setSide}
                        target={nightCss.target}
                        onTarget={nightCss.setTarget}
                        dayAction={(
                            <button
                                type="button"
                                className="reading-appearance-info-btn"
                                aria-label="各套搭配的说明"
                                // 它嵌在「日间模式」那个标签按钮里，不拦住这一下就会顺带切到日间
                                onClick={(e) => { e.stopPropagation(); setLookInfoOpen(true); }}
                            >
                                <Info size={14} strokeWidth={2} aria-hidden="true" />
                            </button>
                        )}
                    />
                    {/* 原来是那行提示小字；说明收进「i」按钮后留个空占位，间距和以前一样不挤 */}
                    <div className="night-side-hint reading-appearance-night-spacer" aria-hidden="true" />
                </div>

                {section === null && (
                    <div className="reading-settings-page-groups">
                        <section className="reading-settings-page-group">
                            <div className="reading-settings-page-card">
                                <button
                                    type="button"
                                    className="reading-settings-page-row"
                                    onClick={() => setSection("basics")}
                                >
                                    <span className="reading-settings-page-row-icon"><BookOpenText size={17} strokeWidth={1.8} /></span>
                                    <span className="reading-settings-page-row-label">基础样式</span>
                                    <span className="reading-settings-page-row-value">
                                        {draft.fontSize}px · 行距 {draft.lineHeight.toFixed(1)}
                                    </span>
                                    <ChevronRight size={16} strokeWidth={1.9} className="reading-settings-page-row-chevron" aria-hidden="true" />
                                </button>
                                <button
                                    type="button"
                                    className="reading-settings-page-row"
                                    onClick={() => setSection("annotation")}
                                >
                                    <span className="reading-settings-page-row-icon"><Highlighter size={17} strokeWidth={1.8} /></span>
                                    <span className="reading-settings-page-row-label">批注样式</span>
                                    <span className="reading-settings-page-row-value">字体 · 颜色 · 高亮划线</span>
                                    <ChevronRight size={16} strokeWidth={1.9} className="reading-settings-page-row-chevron" aria-hidden="true" />
                                </button>
                                <button
                                    type="button"
                                    className="reading-settings-page-row"
                                    onClick={() => setSection("css")}
                                >
                                    <span className="reading-settings-page-row-icon"><Code2 size={17} strokeWidth={1.8} /></span>
                                    <span className="reading-settings-page-row-label">自定义 CSS</span>
                                    <span className="reading-settings-page-row-value">{cssEditing.trim() ? "已写" : "未设置"}</span>
                                    <ChevronRight size={16} strokeWidth={1.9} className="reading-settings-page-row-chevron" aria-hidden="true" />
                                </button>
                            </div>
                        </section>
                        <ReadingFontDiagnostics appearance={appearance} loadedFonts={loadedFonts} />
                    </div>
                )}

                <div className="reading-settings-page-panel" hidden={section === null}>
                    <div className="reading-settings-grid">
                        <div className="reading-appearance-block" hidden={section !== "basics"}>
                <ReadingFontTier
                    flat
                    heading="正文样式"
                    value={draft.fontFamily}
                    inheritedCss="var(--app-font-family)"
                    loadedCustomFamily={clearCustomFont ? undefined : loadedFonts.body}
                    customFontName={draft.customFontName}
                    pendingFile={customFontFile}
                    disabled={saving}
                    onChangeFamily={(next) => setDraft((prev) => ({
                        ...prev,
                        fontFamily: next as ReadingAppearance["fontFamily"],
                    }))}
                    onPickFile={(file) => {
                        setCustomFontFile(file);
                        setClearCustomFont(false);
                        setDraft((prev) => ({ ...prev, fontFamily: "custom", customFontName: file.name }));
                    }}
                    onClearFont={() => {
                        setCustomFontFile(null);
                        setClearCustomFont(true);
                        setDraft((prev) => ({ ...prev, customFontName: undefined }));
                    }}
                >
                    <Slider
                        label="字号"
                        min={14}
                        max={28}
                        step={1}
                        value={draft.fontSize}
                        onChange={(e) => setDraft((prev) => ({ ...prev, fontSize: Number(e.target.value) }))}
                        displayValue={`${draft.fontSize}px`}
                    />
                    <Slider
                        label="行间距"
                        min={1.4}
                        max={2.4}
                        step={0.1}
                        value={draft.lineHeight}
                        onChange={(e) => setDraft((prev) => ({ ...prev, lineHeight: Number(e.target.value) }))}
                        displayValue={draft.lineHeight.toFixed(1)}
                    />
                    <label className="reading-settings-label">
                        <span>文字排版对齐</span>
                        <Select
                            value={draft.textAlign ?? "justify"}
                            onChange={(e) => setDraft((prev) => ({ ...prev, textAlign: e.target.value as ReadingTextAlign }))}
                        >
                            {READING_TEXT_ALIGN_OPTIONS.map((option) => (
                                <option key={option.id} value={option.id}>{option.label}</option>
                            ))}
                        </Select>
                    </label>
                    <div className="reading-settings-color-row reading-look-per-set-row">
                        <span className="reading-settings-label-inline">
                            文字颜色
                            {onNight ? (lookDraft.look.textColor
                                ? <button type="button" className="night-side-copy" onClick={() => editLook({ textColor: undefined })}>改回跟随日间</button>
                                : <span className="reading-look-follow">跟随日间</span>) : null}
                        </span>
                        <ColorInput
                            showHexInput
                            value={onNight ? (lookDraft.look.textColor || draft.textColor) : draft.textColor}
                            onChange={(textColor) => (onNight ? editLook({ textColor }) : setDraft((prev) => ({ ...prev, textColor })))}
                        />
                    </div>
                </ReadingFontTier>

                        </div>
                        <div className="reading-appearance-block" hidden={section !== "annotation"}>
                <ReadingFontTier
                    flat
                    heading="TA的批注样式"
                    value={draft.annotationFontFamily ?? "inherit"}
                    inheritLabel="跟随正文"
                    inheritedCss={bodyCss}
                    loadedCustomFamily={clearAnnotationFont ? undefined : loadedFonts.annotation}
                    customFontName={draft.annotationCustomFontName}
                    pendingFile={annotationFontFile}
                    disabled={saving}
                    onChangeFamily={(next) => setDraft((prev) => ({
                        ...prev,
                        annotationFontFamily: next as ReadingAnnotationFontFamilyId,
                    }))}
                    onPickFile={(file) => {
                        setAnnotationFontFile(file);
                        setClearAnnotationFont(false);
                        setDraft((prev) => ({
                            ...prev,
                            annotationFontFamily: "custom",
                            annotationCustomFontName: file.name,
                        }));
                    }}
                    onClearFont={() => {
                        setAnnotationFontFile(null);
                        setClearAnnotationFont(true);
                        setDraft((prev) => ({ ...prev, annotationCustomFontName: undefined }));
                    }}
                >
                    <Slider
                        label="字号"
                        min={READING_ANNOTATION_FONT_SIZE_MIN}
                        max={READING_ANNOTATION_FONT_SIZE_MAX}
                        step={1}
                        value={draft.annotationFontSize ?? READING_ANNOTATION_STYLE_DEFAULTS.fontSize}
                        onChange={(e) => setDraft((prev) => ({ ...prev, annotationFontSize: Number(e.target.value) }))}
                        displayValue={`${draft.annotationFontSize ?? READING_ANNOTATION_STYLE_DEFAULTS.fontSize}px`}
                    />
                    <Slider
                        label="行间距"
                        min={1.2}
                        max={2.4}
                        step={0.02}
                        value={draft.annotationLineHeight ?? READING_ANNOTATION_STYLE_DEFAULTS.lineHeight}
                        onChange={(e) => setDraft((prev) => ({ ...prev, annotationLineHeight: Number(e.target.value) }))}
                        displayValue={(draft.annotationLineHeight ?? READING_ANNOTATION_STYLE_DEFAULTS.lineHeight).toFixed(2)}
                    />
                    <div className="reading-settings-color-row">
                        <span className="reading-settings-label-inline">文字颜色</span>
                        <ColorInput
                            showHexInput
                            value={draft.annotationTextColor || READING_ANNOTATION_STYLE_DEFAULTS.textColor}
                            onChange={(annotationTextColor) => setDraft((prev) => ({ ...prev, annotationTextColor }))}
                        />
                    </div>
                    <div className="reading-settings-color-row">
                        <span className="reading-settings-label-inline">卡片颜色</span>
                        <ColorInput
                            showHexInput
                            value={draft.annotationCardColor || READING_ANNOTATION_STYLE_DEFAULTS.cardColor}
                            onChange={(annotationCardColor) => setDraft((prev) => ({ ...prev, annotationCardColor }))}
                        />
                    </div>
                </ReadingFontTier>

                <ReadingFontTier
                    flat
                    heading="我的批注样式"
                    value={draft.userAnnotationFontFamily ?? "inherit"}
                    inheritLabel="跟随 TA 的批注"
                    inheritedCss={annotationCss}
                    loadedCustomFamily={clearUserAnnotationFont ? undefined : loadedFonts.userAnnotation}
                    customFontName={draft.userAnnotationCustomFontName}
                    pendingFile={userAnnotationFontFile}
                    disabled={saving}
                    onChangeFamily={(next) => setDraft((prev) => ({
                        ...prev,
                        userAnnotationFontFamily: next as ReadingAnnotationFontFamilyId,
                    }))}
                    onPickFile={(file) => {
                        setUserAnnotationFontFile(file);
                        setClearUserAnnotationFont(false);
                        setDraft((prev) => ({
                            ...prev,
                            userAnnotationFontFamily: "custom",
                            userAnnotationCustomFontName: file.name,
                        }));
                    }}
                    onClearFont={() => {
                        setUserAnnotationFontFile(null);
                        setClearUserAnnotationFont(true);
                        setDraft((prev) => ({ ...prev, userAnnotationCustomFontName: undefined }));
                    }}
                >
                    <Slider
                        label="字号"
                        min={READING_ANNOTATION_FONT_SIZE_MIN}
                        max={READING_ANNOTATION_FONT_SIZE_MAX}
                        step={1}
                        value={draft.userAnnotationFontSize ?? READING_ANNOTATION_STYLE_DEFAULTS.fontSize}
                        onChange={(e) => setDraft((prev) => ({ ...prev, userAnnotationFontSize: Number(e.target.value) }))}
                        displayValue={`${draft.userAnnotationFontSize ?? READING_ANNOTATION_STYLE_DEFAULTS.fontSize}px`}
                    />
                    <Slider
                        label="行间距"
                        min={1.2}
                        max={2.4}
                        step={0.02}
                        value={draft.userAnnotationLineHeight ?? READING_ANNOTATION_STYLE_DEFAULTS.lineHeight}
                        onChange={(e) => setDraft((prev) => ({ ...prev, userAnnotationLineHeight: Number(e.target.value) }))}
                        displayValue={(draft.userAnnotationLineHeight ?? READING_ANNOTATION_STYLE_DEFAULTS.lineHeight).toFixed(2)}
                    />
                    <div className="reading-settings-color-row">
                        <span className="reading-settings-label-inline">文字颜色</span>
                        <ColorInput
                            showHexInput
                            value={draft.userAnnotationTextColor || READING_ANNOTATION_STYLE_DEFAULTS.userTextColor}
                            onChange={(userAnnotationTextColor) => setDraft((prev) => ({ ...prev, userAnnotationTextColor }))}
                        />
                    </div>
                    <div className="reading-settings-color-row">
                        <span className="reading-settings-label-inline">卡片颜色</span>
                        <ColorInput
                            showHexInput
                            value={draft.userAnnotationCardColor || READING_ANNOTATION_STYLE_DEFAULTS.userCardColor}
                            onChange={(userAnnotationCardColor) => setDraft((prev) => ({ ...prev, userAnnotationCardColor }))}
                        />
                    </div>
                </ReadingFontTier>

                <ReadingSettingsSection flat icon={<Highlighter size={15} />} title="高亮与划线">
                    <p className="reading-settings-inline-note">
                        <span>自己划的和 TA 划的分开配色，一眼看得出这道线是谁划的。</span>
                    </p>
                    {([
                        {
                            title: "我划的",
                            highlight: draft.highlightColor || READING_ANNOTATION_STYLE_DEFAULTS.highlightColor,
                            underline: draft.underlineColor || READING_ANNOTATION_STYLE_DEFAULTS.underlineColor,
                            onHighlight: (highlightColor: string) => setDraft((prev) => ({ ...prev, highlightColor })),
                            onUnderline: (underlineColor: string) => setDraft((prev) => ({ ...prev, underlineColor })),
                        },
                        {
                            title: "TA 划的",
                            highlight: draft.charHighlightColor || READING_ANNOTATION_STYLE_DEFAULTS.charHighlightColor,
                            underline: draft.charUnderlineColor || READING_ANNOTATION_STYLE_DEFAULTS.charUnderlineColor,
                            onHighlight: (charHighlightColor: string) => setDraft((prev) => ({ ...prev, charHighlightColor })),
                            onUnderline: (charUnderlineColor: string) => setDraft((prev) => ({ ...prev, charUnderlineColor })),
                        },
                    ]).map((tier) => (
                        <div key={tier.title} className="reading-mark-tier">
                            <span className="reading-settings-label-inline">{tier.title}</span>
                            <div className="reading-settings-color-row">
                                <span className="reading-settings-label-inline">高亮颜色</span>
                                <ColorInput showHexInput value={tier.highlight} onChange={tier.onHighlight} />
                            </div>
                            <div className="reading-settings-color-row">
                                <span className="reading-settings-label-inline">划线颜色</span>
                                <ColorInput showHexInput value={tier.underline} onChange={tier.onUnderline} />
                            </div>
                            <div className="reading-mark-preview">
                                <span
                                    className="reading-mark"
                                    data-style="highlight"
                                    style={{ background: readingMarkColor(tier.highlight, 0.72) }}
                                >高亮效果</span>
                                <span
                                    className="reading-mark"
                                    data-style="underline"
                                    style={{ borderBottomColor: readingMarkColor(tier.underline, 0.85) }}
                                >划线效果</span>
                            </div>
                        </div>
                    ))}
                </ReadingSettingsSection>

                        </div>
                        <div className="reading-appearance-block" hidden={section !== "basics"}>
                <ReadingSettingsSection flat icon={<Palette size={15} />} title="全屏背景">
                    {onNight ? (
                        <div className="night-side-hint reading-look-per-set">
                            {backgroundHint}
                            {lookBackgroundSet ? (
                                <button
                                    type="button"
                                    className="night-side-copy"
                                    onClick={() => editLook({ background: undefined, backgroundAsset: undefined, backgroundBrightness: undefined }, null)}
                                >
                                    改回跟随日间
                                </button>
                            ) : null}
                        </div>
                    ) : null}
                    <div
                        className="reading-bg-preview"
                        style={hasPreview ? { backgroundImage: backgroundPreviewLayers } : undefined}
                    >
                        {!hasPreview && <span>书架页和阅读页共用背景</span>}
                    </div>
                    {hasPreview && (
                        <Slider
                            label="背景亮度"
                            min={READING_BG_BRIGHTNESS_MIN}
                            max={READING_BG_BRIGHTNESS_MAX}
                            step={0.05}
                            value={shownBrightness ?? 1}
                            onChange={(e) => {
                                const backgroundBrightness = Number(e.target.value);
                                if (onNight) editLook({ backgroundBrightness });
                                else setDraft((prev) => ({ ...prev, backgroundBrightness }));
                            }}
                            displayValue={`${Math.round((shownBrightness ?? 1) * 100)}%`}
                        />
                    )}
                    <div className="reading-settings-actions">
                        <button
                            type="button"
                            className="ui-btn ui-btn-outline"
                            onClick={() => fileRef.current?.click()}
                            disabled={saving}
                        >
                            <ImagePlus size={14} />
                            <span>{hasPreview ? "更换背景" : "选择背景"}</span>
                        </button>
                        <button
                            type="button"
                            className="ui-btn ui-btn-ghost"
                            onClick={() => {
                                if (onNight) {
                                    editLook({ background: "none", backgroundAsset: undefined }, null);
                                    return;
                                }
                                setBackgroundFile(null);
                                setClearBackground(true);
                                setPreviewUrl(null);
                            }}
                            disabled={saving || !hasPreview}
                        >
                            <Trash2 size={14} />
                            <span>清除</span>
                        </button>
                    </div>
                    <input
                        ref={fileRef}
                        type="file"
                        accept="image/*"
                        className="hidden"
                        onChange={(e) => {
                            const file = e.target.files?.[0] || null;
                            e.target.value = "";
                            if (!file) return;
                            if (onNight) {
                                editLook({ background: "own" }, file);
                                return;
                            }
                            setBackgroundFile(file);
                            setClearBackground(false);
                        }}
                    />
                </ReadingSettingsSection>

                        </div>
                        <div className="reading-appearance-block reading-appearance-block--plain" hidden={section !== "css"}>
                <ReadingSettingsSection flat hideHeading icon={<Code2 size={15} />} title="自定义 CSS">
                    <p className="reading-settings-inline-note">
                        <span>只作用在阅读 app 内部。常用类名：.reading-line（正文）、.reading-annotation（批注卡片）、.reading-list-item（书架条目）。</span>
                    </p>
                    <div className="reading-look-per-set">
                        <NightSideTabs state={nightCss} dayValue={customCssDraft} hideSwitch />
                    </div>
                    <textarea
                        className="reading-custom-css-input"
                        value={cssEditing}
                        onChange={(e) => setCssEditing(e.target.value)}
                        placeholder={".reading-annotation { border-radius: 10px; }"}
                        spellCheck={false}
                        autoCapitalize="off"
                        autoCorrect="off"
                        disabled={saving}
                    />
                    <div className="reading-settings-actions reading-css-actions">
                        <CSSSchemeBar
                            target={READING_CSS_SCHEME_TARGET}
                            currentCSS={cssEditing}
                            onLoad={setCssEditing}
                            btnStyle={{
                                width: 34,
                                height: 34,
                                borderRadius: 8,
                                border: "1px solid var(--reading-warm-card-border, #f0e8da)",
                                background: "rgba(255, 255, 255, 0.6)",
                                color: "var(--reading-warm-ink, #111)",
                            }}
                        />
                        <button
                            type="button"
                            className="ui-btn ui-btn-ghost reading-css-clear-btn"
                            onClick={() => setCssEditing("")}
                            disabled={saving || !cssEditing}
                        >
                            <Trash2 size={14} />
                            <span>清空</span>
                        </button>
                    </div>
                </ReadingSettingsSection>
                        </div>
                    </div>
                </div>
            </div>

            {lookInfoOpen && (
                <ContentDialog
                    title="各套搭配"
                    confirmLabel="知道了"
                    cancelLabel=""
                    onConfirm={() => setLookInfoOpen(false)}
                    onCancel={() => setLookInfoOpen(false)}
                >
                    <p className="reading-settings-info-text">
                        文字颜色、全屏背景、自定义 CSS 按搭配分开存；其他几项所有搭配共用。
                    </p>
                </ContentDialog>
            )}
        </div>
    );
}
