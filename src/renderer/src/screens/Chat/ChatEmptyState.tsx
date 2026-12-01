import { memo } from "react";
import { Search, Clock, Mail, Code, ChartLine, Bell } from "lucide-react";
import belvebX from "../../assets/belveb-x-white.svg";
import { useI18n } from "../../components/useI18n";
import ProfileAvatar from "../../components/common/ProfileAvatar";
import type { AgentAvatarInfo } from "./MessageRow";

interface Suggestion {
  i18nKey: string;
  Icon: typeof Search;
}

const SUGGESTIONS: Suggestion[] = [
  { i18nKey: "chat.suggestionSearch", Icon: Search },
  { i18nKey: "chat.suggestionMeeting", Icon: Bell },
  { i18nKey: "chat.suggestionEmail", Icon: Mail },
  { i18nKey: "chat.suggestionScript", Icon: Code },
  { i18nKey: "chat.suggestionSchedule", Icon: Clock },
  { i18nKey: "chat.suggestionAnalyze", Icon: ChartLine },
];

interface ChatEmptyStateProps {
  agent?: AgentAvatarInfo;
  onSelectSuggestion: (text: string) => void;
}

export const ChatEmptyState = memo(function ChatEmptyState({
  onSelectSuggestion,
  agent,
}: ChatEmptyStateProps): React.JSX.Element {
  const { t } = useI18n();
  const useProfileAvatar =
    !!agent?.avatar || (!!agent?.name && agent.name !== "default");

  return (
    <div className="chat-empty">
      <div className="chat-empty-icon">
        {useProfileAvatar ? (
          <ProfileAvatar
            name={agent?.name || "default"}
            color={agent?.color}
            avatar={agent?.avatar}
            size={64}
          />
        ) : (
          <img
            className="chat-empty-logo"
            src={belvebX}
            role="img"
            aria-label={t("common.appName")}
            style={{ width: 52, height: 52, display: "block" }}
          />
        )}
      </div>
      <div className="chat-empty-text">{t("chat.emptyTitle")}</div>
      <div className="chat-empty-hint">{t("chat.emptyHint")}</div>
      <div className="chat-empty-suggestions">
        {SUGGESTIONS.map(({ i18nKey, Icon }) => (
          <button
            key={i18nKey}
            className="chat-suggestion"
            onClick={() => onSelectSuggestion(t(i18nKey))}
          >
            <Icon size={16} />
            {t(i18nKey)}
          </button>
        ))}
      </div>
    </div>
  );
});
