import { stripVTControlCharacters } from "node:util";

export const clean = (text) => stripVTControlCharacters(text).replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, " ");
const text = (value) => {
	if (typeof value !== "string") throw new Error("Expected text in the decision audit report.");
	return clean(value);
};
const array = (value) => {
	if (!Array.isArray(value)) throw new Error("Expected an array in the decision audit report.");
	return value;
};

export function parseReport(source) {
	const report = JSON.parse(source);
	const scope = text(report.scope);
	const topics = array(report.topics).map((topic) => ({ title: text(topic.title), findings: array(topic.findings) }));
	const unverified = array(report.unverified);
	if (unverified.length) topics.push({ title: "未確認的事項", findings: unverified, unverified: true });
	let index = 0;
	return { scope, findings: topics.flatMap((topic, topicIndex) => topic.findings.map((finding) => ({
		id: `D${++index}`,
		topic: topic.title,
		topicIndex,
		title: text(finding.title),
		fields: [
			topic.unverified ? ["缺少的證據", text(finding.missing)] : [finding.proposed ? "提案的影響" : "影響", text(finding.effect)],
			...(finding.observed === undefined ? [] : [["實際觀察", text(finding.observed)]]),
			...(finding.rationale === undefined ? [] : [["當時記錄的理由", text(finding.rationale)]]),
			...(finding.evidence === undefined ? [] : [["來源", array(finding.evidence).map(text).join("\n")]]),
		],
	}))) };
}
