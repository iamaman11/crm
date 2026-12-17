import {useCallback,useRef,useState} from "react";
import {exportAutomationProfile,parseAutomationProfile,AutomationServiceScope,AutomationRunDisposition,AutomationRunStatus,AutomationActionKind,AutomationCadenceChangeCommand,AutomationActionPhase,AutomationActionStopReason,AutomationActionAdmissionOutcome,AutomationStepKind,AutomationSlaClock,CasePriority,AutomationTrigger,AutomationRuleLifecycle,AutomationDraftBaseState,AutomationCalendarFrequency,MemberRole,
  AutomationApprovalMode,AutomationApprovalDecision,AutomationApprovalGateStatus,
  AutomationConditionField as Field,AutomationConditionOperator as Op,AutomationConditionOutcome,AutomationSimulationEligibility,TaskPriority,TaskStatus} from "@ultimate-crm/client/cloudflare";
import type {AutomationRule,AutomationRun,SimulateAutomationRuleResponse,WorkspaceSettings} from "@ultimate-crm/client/cloudflare";
import {Button,Card,PageHeader,SelectField,TextField} from "@ultimate-crm/ui";
import {api,newId,dateMillisText} from "./api";
import {useQuery,useMutation,prepareMutation,MutationNotice,QueryNotice,Paging} from "./hooks";
import {taskHref,dealHref,projectHref,serviceHref,documentRevisionHref,ordersHref} from "./routes";
import type {AutomationRunSelection,QuoteReviewSelection} from "./routes";
import {allMembers,humanMember} from "./memberCatalog";
import {allTeams} from "./teamCatalog";
import {AccountPicker} from "./Pickers";
import {SearchField} from "./SearchField";
import {downloadCsv} from "./downloadCsv";

// Localized presentation only. The server's typed values and persisted facts
// are never translated or reinterpreted.
const processTranslations:Readonly<Record<string,readonly [string,string]>>={
  "Отправка Web Chat через адаптер":["Send Web Chat via adapter","Wyślij Web Chat przez adapter"],
  "Последнее действие однократного Workflow. Только подтверждённый личный контакт, действующее согласие и активная редакция шаблона без ручных шагов. Квитанция Workflow подтверждает постановку сообщения в очередь, не внешнюю доставку.":["Last action of a one-off Workflow. Requires a verified personal contact, active consent and an active template revision without manual steps. Workflow receipt proves queue admission, not external delivery.","Ostatnia operacja jednorazowego Workflow. Wymaga zweryfikowanego kontaktu osobistego, aktywnej zgody i aktywnej wersji szablonu bez ręcznych kroków. Potwierdzenie Workflow oznacza dodanie do kolejki, nie zewnętrzne dostarczenie."],
  "ID разговора Web Chat":["Web Chat thread ID","ID rozmowy Web Chat"],
  "Версия разговора":["Thread revision","Wersja rozmowy"],
  "Версия источника Web Chat":["Web Chat source revision","Wersja źródła Web Chat"],
  "Версия права ответа":["Reply grant revision","Wersja prawa odpowiedzi"],
  "ID шаблона ответа":["Reply template ID","ID szablonu odpowiedzi"],
  "Версия шаблона ответа":["Reply template revision","Wersja szablonu odpowiedzi"],
  "Публикация интеграционного события":["Publish integration event","Publikuj zdarzenie integracyjne"],
  "Однократная публикация точной версии участника для зарегистрированного источника. Подтверждение публикации не означает получение внешним потребителем.":["One-off publication of the exact Party revision to a registered source. Publication confirmation is not external consumer delivery.","Jednorazowa publikacja dokładnej wersji strony dla zarejestrowanego źródła. Potwierdzenie publikacji nie oznacza odbioru zewnętrznego."],
  "ID источника интеграции":["Integration source ID","ID źródła integracji"],
  "SHA-256 внешнего идентификатора":["External identifier SHA-256","SHA-256 identyfikatora zewnętrznego"],
  "Версия участника":["Party revision","Wersja strony"],
  "SHA-256 конверта":["Envelope SHA-256","SHA-256 koperty"],
  "Версия интеграционного контракта":["Integration contract revision","Wersja kontraktu integracji"],
  "Создать заказ":["Create order","Utwórz zamówienie"],
  "Создать заказ по принятому предложению":["Create order from accepted quote","Utwórz zamówienie z zaakceptowanej oferty"],
  "Открыть заказ действия":["Open action order","Otwórz zamówienie działania"],
  "Однократное расписание без основной задачи. Укажите принятую клиентом редакцию и версию подтверждения. Следующие действия ожидают исходную квитанцию Orders.":["One-off schedule without a primary task. Specify the customer-accepted quote revision and acceptance version. Dependent actions wait for the original Orders receipt.","Jednorazowy harmonogram bez zadania głównego. Wskaż rewizję oferty zaakceptowaną przez klienta i wersję akceptacji. Działania zależne czekają na oryginalne potwierdzenie Orders."],
  "Согласовать коммерческое предложение":["Approve quote","Zatwierdź ofertę"],
  "Вернуться к предложению":["Back to quote","Wróć do oferty"],
  "Настройка согласования предложения":["Quote approval setup","Konfiguracja zatwierdzania oferty"],
  "Выбранная редакция заполнена из карточки. Укажите согласующих и время запуска, затем опубликуйте правило.":["The selected revision is filled from the quote. Choose approvers and a start time, then publish the rule.","Wybrana rewizja została pobrana z karty oferty. Wybierz zatwierdzających i czas uruchomienia, następnie opublikuj regułę."],
  "ID предложения":["Quote ID","ID oferty"],
  "Редакция предложения":["Quote revision","Rewizja oferty"],
  "Версия предложения":["Quote version","Wersja oferty"],
  "Последнее действие однократного Workflow, после подтверждения остальных действий. Communications повторно проверяет согласие и права перед подготовкой задачи сотрудника. Внешнее сообщение не отправляется.":["Final action of a one-off Workflow, after the other actions are confirmed. Communications rechecks consent and permissions before preparing the employee task. No external message is sent.","Ostatnia operacja jednorazowego Workflow po potwierdzeniu pozostałych działań. Communications ponownie sprawdza zgodę i uprawnienia przed przygotowaniem zadania pracownika. Wiadomość zewnętrzna nie jest wysyłana."],
  "Действия шаблона неизменяемы. Новые действия выполняются после подтверждения всех действий шаблона.":["Template actions are immutable. New actions execute after all template actions are confirmed.","Działania szablonu są niezmienne. Nowe działania wykonują się po potwierdzeniu wszystkich działań szablonu."],
  "Однократное расписание без основной задачи. Укажите точную версию участия; одно изменение на участие в графе.":["One-off schedule without a primary task. Specify the exact enrollment version; one change per enrollment in the graph.","Jednorazowy harmonogram bez zadania głównego. Wskaż dokładną wersję uczestnictwa; jedna zmiana na uczestnictwo w grafie."],
  "Однократное расписание без основной задачи. Укажите точную отправленную редакцию предложения и согласующих действия. Следующие действия ожидают квитанцию Sales.":["One-off schedule without a primary task. Select the exact submitted quote revision and action approvers. Dependent actions wait for the Sales receipt.","Jednorazowy harmonogram bez zadania głównego. Wskaż dokładną przesłaną rewizję oferty i zatwierdzających działanie. Działania zależne czekają na potwierdzenie Sales."],
  "Проверьте сроки, напоминание, лимиты попыток и исполнителя правила.":["Check rule deadlines, reminder, attempt limits and assignee.","Sprawdź terminy, przypomnienie, limity prób i wykonawcę reguły."],
  "Содержимое определения не совпадает с проверенной контрольной суммой.":["Definition content does not match the verified digest.","Treść definicji nie odpowiada zweryfikowanej sumie kontrolnej."],
  "Шаблон действия недоступен или несовместим с закреплённой версией.":["Action template is unavailable or incompatible with the pinned revision.","Szablon działania jest niedostępny lub niezgodny z przypiętą wersją."],
  "Закреплённый рабочий календарь не найден.":["Pinned working calendar not found.","Nie znaleziono przypiętego kalendarza roboczego."],
  "Конфликт изменения. Обновите запись и проверьте данные.":["Concurrent change. Refresh the record and check the data.","Konflikt zmiany. Odśwież rekord i sprawdź dane."],
  "Текст процесса нарушает опубликованный предел длины.":["Process text violates the published length limit.","Tekst procesu przekracza opublikowany limit długości."],
  "Число процесса вне опубликованного диапазона.":["Process number is outside the published range.","Liczba procesu jest poza opublikowanym zakresem."],
  "Не удалось выполнить запрос.":["Request failed.","Nie udało się wykonać żądania."],
  "Сессия завершена. Войдите через Cloudflare Access.":["Session ended. Sign in through Cloudflare Access.","Sesja zakończona. Zaloguj się przez Cloudflare Access."],
  "Недостаточно прав для операции.":["Insufficient permissions.","Brak uprawnień do operacji."],
  "Запись не найдена.":["Record not found.","Nie znaleziono rekordu."],
  "Проверьте введённые данные.":["Check the entered data.","Sprawdź wprowadzone dane."],
  "Операция недоступна в текущем состоянии.":["Operation unavailable in the current state.","Operacja niedostępna w bieżącym stanie."],
  "Сервис временно недоступен. Повторите тот же запрос.":["Service temporarily unavailable. Retry the same request.","Usługa chwilowo niedostępna. Ponów to samo żądanie."],
  "Ошибка сервиса.":["Service error.","Błąd usługi."],
  "Причина остановки действия":["Action stop reason","Przyczyna zatrzymania działania"],
  "Владелец отклонил действие":["Owner rejected action","Właściciel odrzucił działanie"],
  "Согласование завершено без допуска":["Approval ended without admission","Zatwierdzanie zakończone bez dopuszczenia"],
  "Запуск остановлен после ошибки":["Run stopped after failure","Uruchomienie zatrzymane po błędzie"],
  "Исчерпан бюджет запуска":["Run budget exhausted","Wyczerpano budżet uruchomienia"],
  "Версия правила заменена":["Rule revision superseded","Wersja reguły zastąpiona"],
  "Источник устарел":["Source stale","Źródło nieaktualne"],
  "Исчерпан бюджет действия":["Action budget exhausted","Wyczerpano budżet działania"],
  "Время до подтверждения (мс)":["Time to confirmation (ms)","Czas do potwierdzenia (ms)"],
  "Не измерено":["Not measured","Nie zmierzono"],
  "Денежные затраты":["Monetary costs","Koszty pieniężne"],
  "Повторно использовать опубликованную группу":["Reuse published group","Użyj ponownie opublikowanej grupy"],
  "ID исходного правила":["Source rule ID","ID reguły źródłowej"],
  "Версия исходного правила":["Source rule revision","Wersja reguły źródłowej"],
  "Загрузить группы":["Load groups","Wczytaj grupy"],
  "Событие запуска не совпадает.":["Trigger does not match.","Zdarzenie uruchamiające nie jest zgodne."],
  "Использовать группу {number}":["Use group {number}","Użyj grupy {number}"],
  "В этой версии нет групп.":["This revision has no groups.","Ta wersja nie zawiera grup."],
  "Условия закрепляются по опубликованной версии. Действие ветви можно настроить отдельно. Вложенные ссылки не поддерживаются.":["Predicates are pinned to the published revision. The branch action can be configured separately. Nested references are not supported.","Warunki są przypięte do opublikowanej wersji. Działanie gałęzi można skonfigurować osobno. Zagnieżdżone odwołania nie są obsługiwane."],
  "Закреплённый источник":["Pinned source","Przypięte źródło"],
  "Один итог на импорт: завершён полностью, частично, все строки отклонены или отменён. Клиент — явно выбранное место назначения задачи, не каждый импортированный Party.":["One outcome per import: completed, partial, all rows rejected or cancelled. The account is the explicitly chosen task destination, not every imported party.","Jeden wynik na import: zakończony, częściowy, wszystkie wiersze odrzucone lub anulowany. Klient to jawnie wybrane miejsce docelowe zadania, a nie każda importowana strona."],
  "Такты до первой публикации версии не запускаются; пропущенные в период действия версии догоняются по очереди даже после редактирования. Календарная серия сохраняет время суток выбранного часового пояса и исходный день месяца.":["Occurrences before first publication are not executed; those missed during the active revision are caught up in order even after editing. Calendar series preserve local time and the original day of the month.","Terminy sprzed pierwszej publikacji nie są wykonywane; pominięte w okresie obowiązywania wersji są uzupełniane po kolei nawet po edycji. Seria kalendarzowa zachowuje lokalną godzinę i pierwotny dzień miesiąca."],
  "Закреплённая версия":["Pinned revision","Przypięta wersja"],
  "Лимит новой версии: 16 групп, 16 условий в группе и 64 всего. Сейчас: {groups} групп, {conditions} условий.":["Revision limit: 16 groups, 16 predicates per group and 64 total. Current: {groups} groups, {conditions} predicates.","Limit wersji: 16 grup, 16 warunków w grupie i 64 łącznie. Obecnie: {groups} grup, {conditions} warunków."],
  "Срок задачи отсчитывается от первой попытки создания после ожидания и согласования. Повтор не переносит уже зафиксированный срок. Исполнение — ближайший Cron после одобрения и минимального ожидания, до истечения срока согласования.":["The task deadline starts from the first creation attempt after waiting and approval. A retry does not move the pinned deadline. Execution is at the next Cron after approval and minimum wait, before approval expiry.","Termin zadania jest liczony od pierwszej próby utworzenia po oczekiwaniu i zatwierdzeniu. Ponowienie nie zmienia utrwalonego terminu. Wykonanie następuje przy najbliższym Cron po zatwierdzeniu i minimalnym oczekiwaniu, przed wygaśnięciem zgody."],
  "Импорт":["Import","Import"],
  "Успешно":["Completed","Zakończony"],
  "Частично":["Partial","Częściowy"],
  "Все строки отклонены":["All rows rejected","Wszystkie wiersze odrzucone"],
  "Неизвестный итог импорта":["Unknown import outcome","Nieznany wynik importu"],
  "успешно":["succeeded","udane"],
  "отклонено":["rejected","odrzucone"],
  "всего":["total","łącznie"],
  "обработано":["processed","przetworzone"],
  "Такт UTC":["UTC occurrence","Termin UTC"],
  "Эскалация: шаг {step}":["Escalation: step {step}","Eskalacja: krok {step}"],
  "передано":["delegated","przekazano"],
  "Определения различаются. Сравнение полей показывает только отображаемые изменения.":["Definitions differ. The field comparison shows only displayed changes.","Definicje różnią się. Porównanie pól pokazuje tylko wyświetlane zmiany."],
  "Точное совпадение не подтверждено: контрольная сумма недоступна.":["Exact equality is unconfirmed: the digest is unavailable.","Dokładna zgodność niepotwierdzona: suma kontrolna jest niedostępna."],
  "Контрольная сумма определения":["Definition digest","Suma kontrolna definicji"],
  "Без условий":["No conditions","Bez warunków"],
  "И":["AND","I"],
  "ИЛИ":["OR","LUB"],
  "Показать версию правила":["Show rule revision","Pokaż wersję reguły"],
  "Скрыть версию правила":["Hide rule revision","Ukryj wersję reguły"],
  "Опубликованная версия {n}":["Published revision {n}","Opublikowana wersja {n}"],
  "Название задачи":["Task title","Tytuł zadania"],
  "Календарь":["Calendar","Kalendarz"],
  "Интервал":["Interval","Interwał"],
  "Количество":["Count","Liczba"],
  "дни":["days","dni"],
  "недели":["weeks","tygodnie"],
  "месяцы":["months","miesiące"],
  "неизвестно":["unknown","nieznane"],
  "Однократно":["Once","Jednorazowo"],
  "Первый срок UTC":["First deadline UTC","Pierwszy termin UTC"],
  "Местный старт":["Local start","Lokalny początek"],
  "Активно при публикации":["Active when published","Aktywna przy publikacji"],
  "Отключено при публикации":["Disabled when published","Wyłączona przy publikacji"],
  "Повторы":["Retries","Ponowienia"],
  "Базовая задержка":["Base delay","Opóźnienie bazowe"],
  "Группа ИЛИ":["OR group","Grupa LUB"],
  "Действие ветви":["Branch action","Działanie gałęzi"],
  "Достаточно одного одобрения":["One approval is sufficient","Wystarczy jedna zgoda"],
  "Все требуемые решения":["All required decisions","Wszystkie wymagane decyzje"],
  "истечение":["expiry","wygaśnięcie"],
  "Активность":["Activity","Aktywność"],
  "Календарь ожидания":["Wait calendar","Kalendarz oczekiwania"],
  "Клиент импорта":["Import account","Klient importu"],
  "Условия":["Conditions","Warunki"],
  "Согласование":["Approval","Zatwierdzenie"],
  "Проверено без записи: версия {n}.":["Validated without writes: revision {n}.","Sprawdzono bez zapisu: wersja {n}."],
  "Действие: создать задачу":["Action: create task","Działanie: utwórz zadanie"],
  "Групп условий: {count} · Ожидание: {seconds} сек.":["Condition groups: {count} · Wait: {seconds} s.","Grupy warunków: {count} · Oczekiwanie: {seconds} s."],
  "Скачать определение правила":["Download rule definition","Pobierz definicję reguły"],
  "Перенос определения правила":["Rule definition transfer","Przenoszenie definicji reguły"],
  "Файл определения правила":["Rule definition file","Plik definicji reguły"],
  "Пакет содержит ссылки на сотрудников, записи и версии зависимостей. Используйте только разрешённую целевую среду. ID и содержимое не переназначаются автоматически.":["The profile contains staff, record and dependency revision references. Use only an authorized destination. IDs and content are not remapped automatically.","Pakiet zawiera odwołania do pracowników, rekordów i wersji zależności. Używaj tylko autoryzowanego środowiska docelowego. Identyfikatory i treść nie są automatycznie mapowane."],
  "Версия публикации в целевой организации (0 — новое правило)":["Destination publication revision (0 — new rule)","Wersja publikacji w organizacji docelowej (0 — nowa reguła)"],
  "Последний черновик в целевой организации (0 — нет)":["Latest destination draft (0 — none)","Ostatnia wersja robocza w organizacji docelowej (0 — brak)"],
  "Проверить точное определение":["Validate exact definition","Sprawdź dokładną definicję"],
  "Сохранить проверенное определение в черновик":["Save verified definition as a draft","Zapisz zweryfikowaną definicję jako wersję roboczą"],
  "Публикация не выполнена. Для активации используйте сохранённый черновик.":["Not published. Use the saved draft to publish or activate.","Nie opublikowano. Użyj zapisanej wersji roboczej do publikacji lub aktywacji."],
  "При публикации правило будет активным.":["The rule will be active when published.","Reguła będzie aktywna po publikacji."],
  "При публикации правило останется отключённым.":["The rule will remain disabled when published.","Reguła pozostanie wyłączona po publikacji."],
  "Определение проверено без записи.":["Definition validated without writes.","Definicja zweryfikowana bez zapisu."],
  "Неверная версия или файл определения.":["Invalid revision or definition file.","Nieprawidłowa wersja lub plik definicji."],
  "Связанная сделка изменилась во время запуска. Повторите проверку правила.":["The linked deal changed during initiation. Check the rule again.","Powiązana transakcja zmieniła się podczas uruchamiania. Sprawdź regułę ponownie."],
  "Текущий статус связанной сделки":["Current linked deal status","Bieżący stan powiązanej transakcji"],
  "Открыта":["Open","Otwarta"],
  "Выиграна":["Won","Wygrana"],
  "Проиграна":["Lost","Przegrana"],
  "Статус берётся из связанной сделки при проверке или первом запуске. Без доступной сделки результат неизвестен.":["Status comes from the linked deal at preview or first run. Without an accessible deal the result is unknown.","Stan pochodzi z powiązanej transakcji podczas sprawdzenia lub pierwszego uruchomienia. Bez dostępnej transakcji wynik jest nieznany."],
  "Область сервисного запуска":["Service initiation scope","Zakres uruchomienia usługowego"],
  "Одна задача из обычного взаимодействия в своей организации":["One task from an ordinary interaction within this workspace","Jedno zadanie ze zwykłej interakcji we własnej organizacji"],
  "Закреплённая версия членства":["Pinned membership revision","Utrwalona wersja członkostwa"],
  "Сервисный запуск недоступен для этого источника или правила. Требуется штатный администратор.":["Service initiation is unavailable for this source or rule. A human administrator is required.","Uruchomienie usługowe jest niedostępne dla tego źródła lub reguły. Wymagany jest administrator."],
  "Неизвестная область сервисного запуска":["Unknown service initiation scope","Nieznany zakres uruchomienia usługowego"],
  "Текущие лимиты исполнения":["Current execution quotas","Bieżące limity wykonania"],
  "Одновременные попытки правила":["Concurrent attempts for this rule","Równoczesne próby reguły"],
  "Одновременные попытки организации":["Concurrent attempts for this workspace","Równoczesne próby organizacji"],
  "Попытки правила за минуту":["Rule attempts in the last minute","Próby reguły w ostatniej minucie"],
  "Попытки организации за минуту":["Workspace attempts in the last minute","Próby organizacji w ostatniej minucie"],
  "Лимит достигнут":["Limit reached","Osiągnięto limit"],
  "Текущий снимок на момент чтения, не исторические показатели и не денежные затраты.":["Current snapshot at read time, not historical metrics or monetary costs.","Bieżąca migawka w chwili odczytu, nie dane historyczne ani koszty pieniężne."],
  "Автоматизация":["Automation","Automatyzacja"],
  "Настройте, когда создавать задачу, кому её назначить и нужно ли согласование. Автоматические правила работают даже при закрытом CRM.":["Configure when to create a task, who owns it and whether approval is required. Automatic rules work even when CRM is closed.","Skonfiguruj, kiedy tworzyć zadanie, komu je przypisać i czy wymaga zatwierdzenia. Reguły automatyczne działają nawet po zamknięciu CRM."],
  "Автоматические правила проверяются каждые пять минут. Решения, попытки, отмены и результаты видны в истории запусков.":["Automatic rules are checked every five minutes. Decisions, attempts, cancellations and results appear in run history.","Reguły automatyczne są sprawdzane co pięć minut. Decyzje, próby, anulowania i wyniki są widoczne w historii uruchomień."],
  "Правила автоматизации":["Automation rules","Reguły automatyzacji"],
  "Правила":["Rules","Reguły"],
  "Правило":["Rule","Reguła"],
  "Поля процесса":["Process fields","Pola procesu"],
  "Активно":["Active","Aktywna"],
  "Отключено":["Disabled","Wyłączona"],
  "Событие":["Event","Zdarzenie"],
  "Ответственный":["Owner","Odpowiedzialny"],
  "Срок после начала создания задачи":["Deadline after task creation starts","Termin od rozpoczęcia tworzenia zadania"],
  "Ожидание до выполнения":["Wait before execution","Oczekiwanie przed wykonaniem"],
  "Условия: {count} групп (ИЛИ), внутри каждой — И.":["Conditions: {count} OR groups, with AND within each group.","Warunki: {count} grup LUB, wewnątrz każdej — ORAZ."],
  "Ожидание":["Wait","Oczekiwanie"],
  "срок согласования":["approval deadline","termin zatwierdzenia"],
  "Эскалация шага {step} через {seconds} сек.":["Escalation of step {step} after {seconds} s.","Eskalacja kroku {step} po {seconds} s."],
  "Редактировать":["Edit","Edytuj"],
  "Выполнить для взаимодействия":["Run for interaction","Uruchom dla interakcji"],
  "История этого правила":["History of this rule","Historia tej reguły"],
  "Сохранённые черновики":["Saved drafts","Zapisane wersje robocze"],
  "Черновик правила":["Rule draft","Wersja robocza reguły"],
  "Черновик":["Draft","Wersja robocza"],
  "Основа":["Base","Podstawa"],
  "Открыть черновик":["Open draft","Otwórz wersję roboczą"],
  "Перенести на текущую версию":["Rebase draft on current revision","Przenieś na bieżącą wersję"],
  "Опубликовать сохранённый черновик":["Publish saved draft","Opublikuj zapisaną wersję roboczą"],
  "Ручное исполнение":["Manual execution","Wykonanie ręczne"],
  "Взаимодействие — источник":["Source interaction","Interakcja źródłowa"],
  "ID существующего взаимодействия":["Existing interaction ID","ID istniejącej interakcji"],
  "Выберите активное правило и запустите его. Повторный запуск не создаёт новую задачу: сервер использует идентичный Task receipt и зафиксированный источник события.":["Select an active rule and run it. A replay does not create another task: the server uses the same Task receipt and pinned event source.","Wybierz aktywną regułę i uruchom ją. Ponowienie nie tworzy kolejnego zadania: serwer używa tego samego potwierdzenia Task i utrwalonego źródła zdarzenia."],
  "Выберите событие, название задачи и ответственного. При необходимости добавьте условия, ожидание и согласование. Отключение правила запрещает новые исполнения; история сохраняется.":["Select the event, task title and owner. Add conditions, waiting and approval as needed. Disabling a rule prevents new runs; history is preserved.","Wybierz zdarzenie, tytuł zadania i osobę odpowiedzialną. W razie potrzeby dodaj warunki, oczekiwanie i zatwierdzenie. Wyłączenie reguły blokuje nowe uruchomienia; historia zostaje zachowana."],
  "Дополнительные поля процесса":["Additional process fields","Dodatkowe pola procesu"],
  "Результаты проверки условий":["Condition evaluation results","Wyniki sprawdzania warunków"],
  "Правило без условий.":["Rule has no conditions.","Reguła bez warunków."],
  "Выполнено":["Matched","Spełniony"],
  "Не выполнено":["Not matched","Niespełniony"],
  "Неизвестный результат":["Unknown result","Nieznany wynik"],
  "Для исторического запуска отдельные результаты условий не сохранены.":["Individual condition results were not saved for this historical run.","Dla historycznego uruchomienia nie zapisano wyników poszczególnych warunków."],
  "Сделка":["Deal","Transakcja"],
  "Обращение":["Case","Zgłoszenie"],
  "Снимки здоровья":["Health snapshots","Migawki kondycji"],
  "Исходная задача":["Source task","Zadanie źródłowe"],
  "Оригинальный запрос":["Original request","Pierwotne żądanie"],
  "Доказательства исходного запуска":["Original run evidence","Dowody pierwotnego uruchomienia"],
  "Инициатор":["Initiator","Inicjator"],
  "ID события":["Event ID","ID zdarzenia"],
  "Создан":["Created","Utworzono"],
  "Подтверждён":["Confirmed","Potwierdzono"],
  "Не сохранён":["Not saved","Nie zapisano"],
  "Не сохранено":["Not saved","Nie zapisano"],
  "Нет отметки подтверждения":["No confirmation timestamp","Brak czasu potwierdzenia"],
  "SHA-256 исходного намерения":["Original intent SHA-256","SHA-256 pierwotnego zamiaru"],
  "Историческое доказательство отсутствует":["Historical evidence unavailable","Brak historycznego dowodu"],
  "Хеш фиксирует исходное намерение запуска, а не все значения источника. Содержимое исходного запроса и ключ повторного исполнения не раскрываются.":["The hash identifies the original run intent, not every source value. The original request contents and replay key are not disclosed.","Skrót identyfikuje pierwotny zamiar uruchomienia, a nie wszystkie wartości źródła. Treść pierwotnego żądania i klucz ponowienia nie są ujawniane."],
  "Согласуемая задача":["Task for approval","Zadanie do zatwierdzenia"],
  "Исполнитель":["Assignee","Wykonawca"],
  "Срок задачи после начала создания":["Task deadline after creation starts","Termin zadania od rozpoczęcia tworzenia"],
  "Срок задачи":["Task deadline","Termin zadania"],
  "Объединение":["Join","Połączenie"],
  "достаточно одного одобрения":["one approval is sufficient","wystarczy jedna zgoda"],
  "требуются оба одобрения":["both approvals required","wymagane są obie zgody"],
  "Истекает":["Expires","Wygasa"],
  "Одобрить запуск":["Approve run","Zatwierdź uruchomienie"],
  "Отклонить запуск":["Reject run","Odrzuć uruchomienie"],
  "Передать свой голос действующему администратору":["Delegate your vote to an active administrator","Przekaż swój głos aktywnemu administratorowi"],
  "Передать согласование":["Delegate approval","Przekaż zatwierdzenie"],
  "Подтверждённых запусков с измеренным временем: {count}. Включено ожидание согласований и сроков. Сводка — текущий снимок, не только текущая страница. История ошибок учитывает зафиксированные отклонённые, повторяемые и неопределённые результаты исполнения, даже после восстановления. Не включает ошибки до создания запуска. Денежные затраты не измеряются.":["Confirmed runs with measured duration: {count}. Approval and deadline waits are included. The summary is a current snapshot, not just the current page. Error history includes recorded rejected, retryable and unknown execution outcomes, even after recovery. Errors before run creation are excluded. Monetary costs are not measured.","Potwierdzone uruchomienia ze zmierzonym czasem: {count}. Uwzględniono oczekiwanie na zatwierdzenie i terminy. Podsumowanie to bieżąca migawka, a nie tylko bieżąca strona. Historia błędów obejmuje zapisane odrzucone, ponawialne i nieznane wyniki wykonania, również po odzyskaniu. Nie obejmuje błędów przed utworzeniem uruchomienia. Koszty pieniężne nie są mierzone."],
  "Текущая версия выбранного правила":["Current revision of selected rule","Bieżąca wersja wybranej reguły"],
  "Все правила":["All rules","Wszystkie reguły"],
  "Поиск по ID или названию черновика":["Search draft ID or title","Szukaj ID lub nazwy wersji roboczej"],
  "Найти черновик":["Find draft","Szukaj wersji roboczej"],
  "Сбросить поиск черновика":["Reset draft search","Wyczyść wyszukiwanie wersji roboczej"],
  "Состояние основы черновика":["Draft base state","Stan podstawy wersji roboczej"],
  "Все черновики":["All drafts","Wszystkie wersje robocze"],
  "Основа не изменилась":["Base unchanged","Podstawa bez zmian"],
  "Основа изменилась":["Base changed","Podstawa zmieniona"],
  "Архивные черновики":["Archived drafts","Zarchiwizowane wersje robocze"],
  "Черновики не найдены":["No matching drafts","Brak pasujących wersji roboczych"],
  "Поиск по ID или названию правила":["Search rule ID or title","Szukaj ID lub nazwy reguły"],
  "Состояние правила":["Rule lifecycle","Stan reguły"],
  "Активные правила":["Active rules","Aktywne reguły"],
  "Отключённые правила":["Disabled rules","Wyłączone reguły"],
  "Выведенные правила":["Retired rules","Wycofane reguły"],
  "Правила не найдены":["No matching rules","Brak pasujących reguł"],
  "Поиск учитывает регистр букв.":["Search is case-sensitive.","Wyszukiwanie rozróżnia wielkość liter."],
  "Найти":["Find","Szukaj"],
  "Сбросить поиск":["Reset search","Wyczyść wyszukiwanie"],
  "Текст до {length} символов.":["Text up to {length} characters.","Tekst do {length} znaków."],
  "Зависимости проверенной версии":["Dependencies of validated revision","Zależności zweryfikowanej wersji"],
  "Заявленные действия определения":["Declared definition actions","Zadeklarowane działania definicji"],
  "Activities v2 · создание задачи штатным владельцем":["Activities v2 · create task through original owner","Activities v2 · utworzenie zadania przez właściwego właściciela"],
  "Начальная версия выбранного ресурса":["Selected resource base revision","Wersja początkowa wybranego zasobu"],
  "Зависимости действия":["Action dependencies","Zależności działania"],
  "Явный исполнитель":["Explicit owner","Jawny wykonawca"],
  "Исполнитель из правила":["Owner inherited from rule","Wykonawca z reguły"],
  "Клиент назначения":["Destination account","Klient docelowy"],
  "Рабочий календарь":["Business calendar","Kalendarz roboczy"],
  "Согласующие":["Approvers","Zatwierdzający"],
  "Источник группы {number}":["Group {number} source","Źródło grupy {number}"],
  "Снимок источника закреплён":["Source snapshot pinned","Utrwalono migawkę źródła"],
  "Права и факты проверяются при исполнении. Валидация не исполняет действия и не предоставляет дополнительных прав. Симуляция показывает точные операции и версии ресурсов для выбранного события.":["Permissions and facts are checked at execution. Validation does not execute actions or grant additional rights. Simulation shows exact operations and resource revisions for the selected event.","Uprawnienia i fakty są sprawdzane podczas wykonania. Walidacja nie wykonuje działań ani nie nadaje dodatkowych uprawnień. Symulacja pokazuje dokładne operacje i wersje zasobów dla wybranego zdarzenia."],
  "Команда":["Team","Zespół"],
  "Граф черновика":["Draft graph","Graf wersji roboczej"],
  "Публикация поддерживает до 16 задач с зависимостями для всех поддерживаемых событий. Для отдельного срока задайте положительный основной срок.":["Publication supports up to 16 dependent tasks for all supported events. Set a positive primary deadline to override a task deadline.","Publikacja obsługuje do 16 zadań z zależnościami dla wszystkich obsługiwanych zdarzeń. Aby ustawić osobny termin, podaj dodatni termin główny."],
  "В графе есть циклическая зависимость.":["The graph contains a dependency cycle.","Graf zawiera cykl zależności."],
  "Ключ действия повторяется.":["An action key is duplicated.","Klucz działania się powtarza."],
  "Зависимость отсутствует, повторяется или указывает на само действие.":["A dependency is missing, duplicated or self-referential.","Brak zależności, zależność powtórzona lub wskazuje na to samo działanie."],
  "В графе допускается до 16 действий вместе с primary.":["The graph supports up to 16 actions including primary.","Graf obsługuje maksymalnie 16 działań wraz z primary."],
  "Проверьте ключ, название, приоритет и срок действия.":["Check the action key, title, priority and deadline.","Sprawdź klucz, tytuł, priorytet i termin działania."],
  "Не совмещайте сохранённый и пробный графы.":["Do not combine a saved and trial graph.","Nie łącz zapisanego i próbnego grafu."],
  "Дополнительные действия сохраняются только в черновике. Публикация пока недоступна.":["Additional actions are saved only in the draft. Publication is not yet available.","Dodatkowe działania są zapisywane tylko w wersji roboczej. Publikacja nie jest jeszcze dostępna."],
  "Добавить действие черновика":["Add draft action","Dodaj działanie robocze"],
  "Пробный граф действий (только симуляция)":["Trial action graph (simulation only)","Próbny graf działań (tylko symulacja)"],
  "Граф не сохраняется и не публикуется.":["The graph is not saved or published.","Graf nie jest zapisywany ani publikowany."],
  "Добавить пробное действие":["Add trial action","Dodaj działanie próbne"],
  "Ключ действия":["Action key","Klucz działania"],
  "Зависимости (ключи через запятую)":["Dependencies (comma-separated keys)","Zależności (klucze rozdzielone przecinkami)"],
  "Название пробной задачи":["Trial task title","Tytuł próbnego zadania"],
  "Удалить пробное действие":["Remove trial action","Usuń działanie próbne"],
  "План пробного графа":["Trial graph plan","Plan próbnego grafu"],
  "Нет зависимостей":["No dependencies","Brak zależności"],
  "Действия запуска":["Run actions","Działania uruchomienia"],
  "Закреплённое действие":["Pinned action","Utrwalone działanie"],
  "Относительный срок":["Relative deadline","Termin względny"],
  "Создать задачу":["Create task","Utwórz zadanie"],
  "Запланировать напоминание":["Schedule reminder","Zaplanuj przypomnienie"],
  "Существующая задача":["Existing task","Istniejące zadanie"],
  "Найти открытую задачу":["Find an open task","Znajdź otwarte zadanie"],
  "Выберите клиента в расписании, импорте или во всех ветвях условий.":["Select the account in the schedule, import or every condition branch.","Wybierz klienta w harmonogramie, imporcie lub każdej gałęzi warunków."],
  "Закреплённая версия задачи":["Pinned task revision","Utrwalona wersja zadania"],
  "Проверить актуальную версию задачи":["Check current task revision","Sprawdź bieżącą wersję zadania"],
  "Текущая задача":["Current task","Bieżące zadanie"],
  "Задача больше не открыта. Выберите другую задачу.":["The task is no longer open. Select another task.","Zadanie nie jest już otwarte. Wybierz inne zadanie."],
  "Текущая версия отличается. Правило не будет автоматически изменено.":["The current revision differs. The rule will not be changed automatically.","Bieżąca wersja jest inna. Reguła nie zostanie automatycznie zmieniona."],
  "Использовать текущую версию во всех действиях этой задачи":["Use current revision in all actions for this task","Użyj bieżącej wersji we wszystkich działaniach tego zadania"],
  "Задача недоступна для выбранного клиента.":["Task unavailable for the selected account.","Zadanie niedostępne dla wybranego klienta."],
  "Открытых задач нет.":["No open tasks.","Brak otwartych zadań."],
  "Другие задачи":["More tasks","Więcej zadań"],
  "В начало задач":["First task page","Pierwsza strona zadań"],
  "Завершить задачу":["Complete task","Zakończ zadanie"],
  "Напоминание (секунды от первого допуска)":["Reminder (seconds from first admission)","Przypomnienie (sekundy od pierwszego dopuszczenia)"],
  "Неизвестный тип действия":["Unknown action type","Nieznany typ działania"],
  "Квитанция подтверждена":["Receipt confirmed","Potwierdzenie zweryfikowane"],
  "Квитанция обнаружена, требуется сверка":["Receipt observed, reconciliation required","Znaleziono potwierdzenie, wymagane uzgodnienie"],
  "Квитанция ещё не получена":["No receipt yet","Brak potwierdzenia"],
  "Ожидает исполнения":["Waiting for execution","Oczekuje na wykonanie"],
  "Ожидает срока действия":["Waiting for action start time","Oczekuje na termin rozpoczęcia działania"],
  "Действие начнётся не ранее указанного срока от запуска и только после выполнения зависимостей.":["The action starts no earlier than the configured time from run creation and only after its dependencies are satisfied.","Działanie rozpocznie się nie wcześniej niż w ustalonym czasie od uruchomienia i po spełnieniu zależności."],
  "Начало действия (секунды от запуска)":["Action start (seconds from run creation)","Rozpoczęcie działania (sekundy od uruchomienia)"],
  "Начало действия: целое число от 0 до 31 536 000.":["Action start: an integer from 0 to 31,536,000.","Rozpoczęcie działania: liczba całkowita od 0 do 31 536 000."],
  "Ожидает предыдущее действие":["Waiting for preceding action","Oczekuje na poprzednie działanie"],
  "Допущено к исполнению":["Admitted for execution","Dopuszczono do wykonania"],
  "Требуется сверка":["Reconciliation required","Wymagane uzgodnienie"],
  "Действие подтверждено":["Action confirmed","Działanie potwierdzone"],
  "Исполнение остановлено":["Execution stopped","Wykonanie zatrzymane"],
  "Открыть проект":["Open project","Otwórz projekt"],
  "Открыть сделку":["Open deal","Otwórz transakcję"],
  "Открыть обращение":["Open case","Otwórz zgłoszenie"],
  "Квитанция первого действия":["First action receipt","Potwierdzenie pierwszego działania"],
  "Открыть задачу действия":["Open action task","Otwórz zadanie działania"],
  "История допусков действия":["Action admission history","Historia dopuszczeń działania"],
  "Номер попытки запуска":["Run attempt number","Numer próby uruchomienia"],
  "Ошибка действия":["Action error","Błąd działania"],
  "Допуск активен":["Admission in flight","Dopuszczenie aktywne"],
  "Квитанция допуска обнаружена":["Admission receipt observed","Wykryto potwierdzenie dopuszczenia"],
  "Допуск подтверждён квитанцией":["Admission confirmed by receipt","Dopuszczenie potwierdzone"],
  "Ошибка допуска зафиксирована":["Admission failure recorded","Zapisano błąd dopuszczenia"],
  "Исход допуска неизвестен":["Admission outcome unknown","Wynik dopuszczenia nieznany"],
  "Только с неизвестными исходами допусков":["Only runs with unknown admission outcomes","Tylko uruchomienia z nieznanymi wynikami dopuszczeń"],
  "Ожидают моего согласования":["Awaiting my approval","Oczekują na moje zatwierdzenie"],
  "Допусков с неизвестным исходом":["Admissions with unknown outcome","Dopuszczenia z nieznanym wynikiem"],
  "Исполнитель попытки":["Attempt actor","Wykonawca próby"],
  "Время допуска":["Admission time","Czas dopuszczenia"],
  "Изменить задачу":["Update task","Zmień zadanie"],
  "Не изменять":["Keep unchanged","Bez zmian"],
  "Изменить описание":["Change description","Zmień opis"],
  "Целевая задача действия":["Target task","Zadanie docelowe"],
  "Основная задача":["Primary task","Główne zadanie"],
  "Создавать основную задачу":["Create a primary task","Utwórz główne zadanie"],
  "Выберите задачу":["Select a task","Wybierz zadanie"],
  "Название процесса":["Process name","Nazwa procesu"],
  "Исходная задача процесса":["Original source task","Pierwotne zadanie procesu"],
  "Изменение исходной задачи выполняется после всех остальных действий.":["Update the original task after all other actions.","Zmień pierwotne zadanie po wszystkich pozostałych działaniach."],
  "Новое название (пусто — не изменять)":["New subject (empty keeps it)","Nowa nazwa (puste bez zmian)"],
  "Новое описание (пусто — очистить)":["New description (empty clears it)","Nowy opis (puste usuwa opis)"],
  "Очистить срок":["Clear due date","Usuń termin"],
  "Новый срок (секунды от первого допуска; 0 — не изменять)":["New due date (seconds from first admission; 0 keeps it)","Nowy termin (sekundy od pierwszego dopuszczenia; 0 bez zmian)"],
  "Описание будет очищено":["Description will be cleared","Opis zostanie usunięty"],
  "Срок будет очищен":["Due date will be cleared","Termin zostanie usunięty"],
  "Каждое изменение зависит от предыдущей версии задачи.":["Each update depends on the preceding task revision.","Każda zmiana zależy od poprzedniej wersji zadania."],
  "Целевой ресурс":["Target resource","Zasób docelowy"],
  "Время подтверждения":["Confirmation time","Czas potwierdzenia"],
  "Контрольная сумма исходного запроса владельца":["Original owner request digest","Skrót pierwotnego żądania właściciela"],
  "Защитный предел циклов графа":["Graph coordination round ceiling","Limit bezpieczeństwa cykli grafu"],
  "Очередь восстановления":["Recovery queue","Kolejka odzyskiwania"],
  "Причина восстановления действия":["Reason for action recovery","Powód wznowienia działania"],
  "Разрешить одну дополнительную попытку":["Authorize one additional attempt","Zezwól na jedną dodatkową próbę"],
  "Оператор разрешил дополнительную попытку":["Operator authorized an additional attempt","Operator zezwolił na dodatkową próbę"],
  "Разрешение не является подтверждением исполнения. Срок, согласование и полномочия сохраняются.":["Authorization is not proof of execution. Deadlines, approvals and authority remain in force.","Zezwolenie nie potwierdza wykonania. Terminy, zatwierdzenia i uprawnienia pozostają w mocy."],
  "Исчерпанный лимит допускает одну дополнительную попытку с причиной, если сервер разрешает восстановление. Отклонение и согласования не обходятся.":["An exhausted budget permits one additional attempt with a reason when the server allows recovery. Rejections and approvals cannot be bypassed.","Wyczerpany limit pozwala na jedną dodatkową próbę z uzasadnieniem, jeśli serwer zezwala na wznowienie. Odrzucenia i zatwierdzenia nie są pomijane."],
  "Все состояния":["All states","Wszystkie stany"],
  "Требуется сверка квитанции":["Receipt reconciliation needed","Wymagane uzgodnienie potwierdzenia"],
  "Отказ или исчерпанный лимит":["Rejected or exhausted budget","Odrzucone lub wyczerpany limit"],
  "Сверка использует исходную квитанцию. Отказ и исчерпание лимита не разрешают новую попытку.":["Reconciliation uses the original receipt. Rejection and exhaustion do not authorize a new attempt.","Uzgodnienie wykorzystuje pierwotne potwierdzenie. Odrzucenie i wyczerpanie limitu nie uprawniają do nowej próby."],
  "Запланировано действий":["Planned actions","Zaplanowane działania"],
  "Подтверждено действий":["Confirmed actions","Potwierdzone działania"],
  "Попыток отдельных действий":["Individual action attempts","Próby poszczególnych działań"],
  "Зафиксировано ошибок действий":["Recorded action failures","Zarejestrowane błędy działań"],
  "Повтор не ранее":["Retry not before","Ponowienie nie wcześniej niż"],
  "Состояние общего согласования":["Shared approval status","Stan wspólnego zatwierdzenia"],
  "Индивидуальное согласование действия":["Individual action approval","Indywidualne zatwierdzenie działania"],
  "Одобрить действие":["Approve action","Zatwierdź działanie"],
  "Отклонить действие":["Reject action","Odrzuć działanie"],
  "Согласование действия":["Action approval","Zatwierdzenie działania"],
  "Первый согласующий действия":["First action approver","Pierwszy zatwierdzający działanie"],
  "Второй согласующий действия":["Second action approver","Drugi zatwierdzający działanie"],
  "Задержка согласования действия (сек.)":["Action approval delay (sec.)","Opóźnienie zatwierdzenia działania (sek.)"],
  "Истечение согласования действия (сек.)":["Action approval expiry (sec.)","Wygaśnięcie zatwierdzenia działania (sek.)"],
  "Эскалация согласования действия":["Action approval escalation","Eskalacja zatwierdzenia działania"],
  "Сроки согласования действия должны быть целыми неотрицательными числами.":["Action approval times must be non-negative integers.","Czasy zatwierdzenia działania muszą być nieujemnymi liczbami całkowitymi."],
  "Действия, охваченные согласованием":["Actions covered by approval","Działania objęte zatwierdzeniem"],
  "Исполняемые действия отсутствуют":["No executable actions","Brak działań do wykonania"],
  "Шаблон действия":["Action template","Szablon działania"],
  "Повторно использовать действие":["Reuse action","Użyj ponownie działania"],
  "ID правила-шаблона":["Template rule ID","ID reguły szablonu"],
  "Версия правила-шаблона":["Template rule version","Wersja reguły szablonu"],
  "Загрузить действие":["Load action","Wczytaj działanie"],
  "Использовать действие":["Use action","Użyj działania"],
  "Отвязать шаблон":["Detach template","Odłącz szablon"],
  "Вложенные шаблоны не поддерживаются.":["Nested templates are not supported.","Szablony zagnieżdżone nie są obsługiwane."],
  "Поиск запуска":["Find run","Znajdź uruchomienie"],
  "ID записи, события, задачи или запроса":["Record, event, task or request ID","ID rekordu, zdarzenia, zadania lub żądania"],
  "Найти запуск":["Find run","Znajdź uruchomienie"],
  "Сбросить поиск запуска":["Clear run search","Wyczyść wyszukiwanie uruchomienia"],
  "Поиск по точному ID:":["Exact ID search:","Wyszukiwanie według dokładnego ID:"],
  "Приоритет исходной задачи":["Source task priority","Priorytet zadania źródłowego"],
  "Длина описания исходной задачи (символы)":["Source task description length (characters)","Długość opisu zadania źródłowego (znaki)"],
  "Напоминание исходной задачи настроено":["Source task has a reminder","Zadanie źródłowe ma przypomnienie"],
  "Тип взаимодействия":["Interaction type","Typ interakcji"],
  "Направление Telegram":["Telegram direction","Kierunek Telegram"],
  "Звонок":["Call","Rozmowa"],
  "Встреча":["Meeting","Spotkanie"],
  "Заметка":["Note","Notatka"],
  "Входящее сообщение":["Inbound message","Wiadomość przychodząca"],
  "Исходящее сообщение":["Outbound message","Wiadomość wychodząca"],
  "Для взаимодействия без Telegram направление неизвестно.":["For a non-Telegram interaction, direction is unknown.","Dla interakcji bez Telegram kierunek jest nieznany."],
  "Текущий тип владельца":["Current owner type","Bieżący typ właściciela"],
  "Текущий сотрудник (ID)":["Current staff member (ID)","Bieżący pracownik (ID)"],
  "Текущая команда (ID)":["Current team (ID)","Bieżący zespół (ID)"],
  "Недоступный исполнитель":["Unavailable assignee","Niedostępny wykonawca"],
  "Назначить сотруднику или команде":["Assign to staff or team","Przypisz pracownikowi lub zespołowi"],
  "Выберите исполнителя":["Select assignee","Wybierz wykonawcę"],
  "Приоритет создаваемой задачи":["Created task priority","Priorytet tworzonego zadania"],
  "Напоминание после начала создания задачи (секунды; 0 — без напоминания)":["Reminder after task creation starts (seconds; 0 — none)","Przypomnienie po rozpoczęciu tworzenia zadania (sekundy; 0 — brak)"],
  "Напоминание должно быть от 0 до срока задачи.":["Reminder must be between zero and the task deadline.","Przypomnienie musi mieścić się między zerem a terminem zadania."],
  "Напоминание":["Reminder","Przypomnienie"],
  "Низкий приоритет":["Low priority","Niski priorytet"],
  "Обычный приоритет":["Normal priority","Zwykły priorytet"],
  "Высокий приоритет":["High priority","Wysoki priorytet"],
  "Срочный приоритет":["Urgent priority","Pilny priorytet"],
  "Симуляция черновика":["Draft simulation","Symulacja wersji roboczej"],
  "Симуляция правила":["Rule simulation","Symulacja reguły"],
  "Скрыть симуляцию":["Hide simulation","Ukryj symulację"],
  "Проверка черновика без записи":["Read-only draft test","Test wersji roboczej bez zapisu"],
  "Проверка без записи":["Read-only test","Test bez zapisu"],
  "Проверить без записи":["Test without writing","Sprawdź bez zapisu"],
  "Проверка неопубликованного черновика (предполагаемая версия {n})":["Test unpublished draft (proposed revision {n})","Test nieopublikowanej wersji roboczej (planowana wersja {n})"],
  "Проверка версии {n}":["Test revision {n}","Test wersji {n}"],
  "без создания запуска, задачи или квитанции.":["without creating a run, task or receipt.","bez tworzenia uruchomienia, zadania ani potwierdzenia."],
  "Используйте доступное взаимодействие.":["Use an accessible interaction.","Użyj dostępnej interakcji."],
  "Используйте доступную задачу; повторная обработка зависит от журнала исполнений.":["Use an accessible task; reprocessing depends on execution history.","Użyj dostępnego zadania; ponowne przetwarzanie zależy od historii wykonania."],
  "Проверяется условное наступление выбранного времени, не очередь исполнения.":["This checks the hypothetical occurrence of the chosen time, not the execution queue.","Sprawdzane jest hipotetyczne wystąpienie wybranego czasu, a nie kolejka wykonania."],
  "Введите синтетические факты; они не меняют исходные записи.":["Enter synthetic facts; they do not change source records.","Wprowadź dane syntetyczne; nie zmieniają rekordów źródłowych."],
  "Укажите задачу, клиента и версию назначения. Факты берутся из исходной квитанции.":["Enter the task, account and assignment revision. Facts come from the original receipt.","Podaj zadanie, klienta i wersję przypisania. Fakty pochodzą z pierwotnego potwierdzenia."],
  "ID клиента исходной задачи":["Source task account ID","ID klienta zadania źródłowego"],
  "Взаимодействие для симуляции":["Interaction for simulation","Interakcja do symulacji"],
  "ID задачи":["Task ID","ID zadania"],
  "ID условной сделки":["Hypothetical deal ID","ID hipotetycznej szansy sprzedaży"],
  "ID условного снимка":["Hypothetical snapshot ID","ID hipotetycznej migawki"],
  "ID условного импорта":["Hypothetical import ID","ID hipotetycznego importu"],
  "ID условной записи":["Hypothetical record ID","ID hipotetycznego rekordu"],
  "ID условного клиента":["Hypothetical account ID","ID hipotetycznego klienta"],
  "Версия события":["Event revision","Wersja zdarzenia"],
  "Время наступления (Unix мс)":["Occurrence time (Unix ms)","Czas wystąpienia (Unix ms)"],
  "Предыдущий владелец":["Previous owner","Poprzedni właściciel"],
  "Текущая очередь":["Current queue","Bieżąca kolejka"],
  "Текущий владелец":["Current owner","Bieżący właściciel"],
  "Предыдущий исполнитель":["Previous assignee","Poprzedni wykonawca"],
  "Текущий исполнитель":["Current assignee","Bieżący wykonawca"],
  "Текущая команда":["Current team","Bieżący zespół"],
  "Предыдущее состояние":["Previous state","Poprzedni stan"],
  "Текущее состояние":["Current state","Bieżący stan"],
  "Здоровый":["Healthy","Zdrowy"],
  "Наблюдение":["Watch","Obserwacja"],
  "Риск":["At risk","Zagrożony"],
  "Предыдущая оценка":["Previous score","Poprzednia ocena"],
  "Текущая оценка":["Current score","Bieżąca ocena"],
  "Результат импорта":["Import outcome","Wynik importu"],
  "Завершён":["Completed","Ukończony"],
  "Частичный":["Partial","Częściowy"],
  "Отклонён":["Rejected","Odrzucony"],
  "Отменён":["Cancelled","Anulowany"],
  "Ошибочные строки":["Invalid rows","Błędne wiersze"],
  "Обработанные строки":["Processed rows","Przetworzone wiersze"],
  "Изменение":["Update","Zmiana"],
  "Переход":["Move","Przejście"],
  "Закрытие":["Close","Zamknięcie"],
  "Повторное открытие":["Reopen","Ponowne otwarcie"],
  "Предыдущий этап (если известен)":["Previous stage (if known)","Poprzedni etap (jeśli znany)"],
  "Текущий этап":["Current stage","Bieżący etap"],
  "Предыдущий статус (если известен)":["Previous status (if known)","Poprzedni status (jeśli znany)"],
  "Текущий статус":["Current status","Bieżący status"],
  "Не удалось выполнить симуляцию":["Simulation failed","Nie udało się wykonać symulacji"],
  "Планируются действия (не выполнены)":["Actions planned (not executed)","Zaplanowano działania (niewykonane)"],
  "Введите целые числа, допустимые для передачи на сервер.":["Enter whole numbers representable in the server request.","Wprowadź liczby całkowite możliwe do przesłania na serwer."],
  "Процесс без создания основной задачи":["Process without primary task creation","Proces bez tworzenia głównego zadania"],
  "Планируется создание задачи (не выполнено)":["Task creation planned (not executed)","Zaplanowano utworzenie zadania (nie wykonano)"],
  "Действие не планируется":["No action planned","Nie zaplanowano działania"],
  "срок":["deadline","termin"],
  "ожидание":["wait","oczekiwanie"],
  "Проверка зависимостей:":["Dependency check:","Weryfikacja zależności:"],
  "неопубликованный черновик":["unpublished draft","nieopublikowana wersja robocza"],
  "текущая версия":["current revision","bieżąca wersja"],
  "историческая версия":["historical revision","historyczna wersja"],
  "права будущего автора проверены":["prospective author's authority checked","sprawdzono uprawnienia przyszłego autora"],
  "полномочия автора действуют":["author's authority is active","uprawnienia autora są aktywne"],
  "полномочия автора не подтверждены":["author's authority is unconfirmed","uprawnienia autora nie są potwierdzone"],
  "исполнитель активен":["assignee active","wykonawca aktywny"],
  "исполнитель недоступен":["assignee unavailable","wykonawca niedostępny"],
  "согласующие доступны":["approvers available","zatwierdzający dostępni"],
  "согласующий недоступен":["approver unavailable","zatwierdzający niedostępny"],
  "Результат не является разрешением на исполнение. Реальный запуск заново проверит права и источник.":["The result is not authorization to execute. A real run rechecks authority and source.","Wynik nie stanowi zezwolenia na wykonanie. Rzeczywiste uruchomienie ponownie sprawdzi uprawnienia i źródło."],
  "Версии правила":["Rule revisions","Wersje reguły"],
  "Скрыть сравнение":["Hide comparison","Ukryj porównanie"],
  "Сравнить версии":["Compare revisions","Porównaj wersje"],
  "Номер версии для сравнения":["Revision number to compare","Numer wersji do porównania"],
  "Укажите опубликованную версию от 1 до {n}.":["Enter a published revision from 1 to {n}.","Podaj opublikowaną wersję od 1 do {n}."],
  "Версия {old} → текущая {next}":["Revision {old} → current {next}","Wersja {old} → bieżąca {next}"],
  "Настройки совпадают.":["Settings match.","Ustawienia są zgodne."],
  "Клонировать версию":["Clone revision","Klonuj wersję"],
  "Восстановить в редакторе":["Restore in editor","Przywróć w edytorze"],
  "Клон отключён до явной активации. Восстановление создаёт новую версию после проверки и публикации.":["The clone remains disabled until activated. Restoration creates a new revision after validation and publication.","Klon pozostaje wyłączony do aktywacji. Przywrócenie tworzy nową wersję po weryfikacji i publikacji."],
  "История черновика":["Draft history","Historia wersji roboczej"],
  "Скрыть историю черновика":["Hide draft history","Ukryj historię wersji roboczej"],
  "Номер сохранённого черновика":["Saved draft number","Numer zapisanej wersji roboczej"],
  "Укажите версию черновика от 1 до {n}.":["Enter a draft revision from 1 to {n}.","Podaj wersję roboczą od 1 do {n}."],
  "Черновик {old} → последний {next}":["Draft {old} → latest {next}","Wersja robocza {old} → ostatnia {next}"],
  "Основа выбранного черновика: {old} · действующая публикация: {next}":["Selected draft base: {old} · active publication: {next}","Podstawa wybranej wersji roboczej: {old} · aktywna publikacja: {next}"],
  "Настройки черновиков совпадают.":["Draft settings match.","Ustawienia wersji roboczych są zgodne."],
  "Восстановить черновик в редакторе":["Restore draft in editor","Przywróć wersję roboczą w edytorze"],
  "Просмотр не меняет историю. Восстановление подготавливает значения на текущей основе; сохранение создаёт новую ревизию с проверкой последней версии черновика.":["Viewing does not change history. Restoration prepares values on the current base; saving creates a new revision with a latest-draft check.","Podgląd nie zmienia historii. Przywrócenie przygotowuje wartości na bieżącej podstawie; zapis tworzy nową wersję z weryfikacją ostatniej wersji roboczej."],
  "Событие запуска":["Trigger event","Zdarzenie uruchamiające"],
  "Название новой задачи":["New task title","Tytuł nowego zadania"],
  "Назначить активному сотруднику":["Assign to active staff member","Przypisz aktywnemu pracownikowi"],
  "Срок после начала создания задачи (секунды; 0 — без срока)":["Task deadline after creation starts (seconds; 0 — none)","Termin od rozpoczęcia tworzenia zadania (sekundy; 0 — brak)"],
  "Клиент для задачи по импорту":["Account for import task","Klient dla zadania importu"],
  "Клиент для расписания":["Account for schedule","Klient dla harmonogramu"],
  "Первый срок UTC (ISO, с Z)":["First UTC occurrence (ISO, with Z)","Pierwszy termin UTC (ISO, z Z)"],
  "Тип повторения":["Recurrence type","Typ powtarzania"],
  "Интервал повторения (секунды, 0 — однократно)":["Repeat interval (seconds, 0 — once)","Interwał powtarzania (sekundy, 0 — jednorazowo)"],
  "Часовой пояс расписания IANA (пусто — UTC)":["IANA schedule time zone (blank — UTC)","Strefa czasowa IANA harmonogramu (puste — UTC)"],
  "Первый местный срок (YYYY-MM-DDTHH:mm:ss)":["First local occurrence (YYYY-MM-DDTHH:mm:ss)","Pierwszy termin lokalny (YYYY-MM-DDTHH:mm:ss)"],
  "Календарный интервал":["Calendar interval","Interwał kalendarzowy"],
  "Количество дат":["Number of dates","Liczba dat"],
  "Ожидание до выполнения (секунды, 0 — сразу)":["Wait before execution (seconds, 0 — immediate)","Oczekiwanie przed wykonaniem (sekundy, 0 — natychmiast)"],
  "Рабочий календарь ожидания":["Business calendar for waiting","Kalendarz roboczy oczekiwania"],
  "Число попыток (0 — стандартные 5)":["Attempt limit (0 — default 5)","Limit prób (0 — domyślnie 5)"],
  "Начальная задержка повтора (секунды, 0 — стандартные 5)":["Initial retry delay (seconds, 0 — default 5)","Początkowe opóźnienie ponowienia (sekundy, 0 — domyślnie 5)"],
  "Факт":["Fact","Fakt"],
  "Сравнение":["Comparison","Porównanie"],
  "Клиент условия":["Condition account","Klient warunku"],
  "Значение условия":["Condition value","Wartość warunku"],
  "Режим согласования":["Approval mode","Tryb zatwierdzania"],
  "Первый согласующий":["First approver","Pierwszy zatwierdzający"],
  "Второй согласующий":["Second approver","Drugi zatwierdzający"],
  "Минимальное ожидание от запуска (секунды)":["Minimum wait after start (seconds)","Minimalne oczekiwanie od uruchomienia (sekundy)"],
  "Истечение от запуска (секунды)":["Expiry after start (seconds)","Wygaśnięcie od uruchomienia (sekundy)"],
  "Эскалация ожидающего согласования":["Pending approval escalation","Eskalacja oczekującego zatwierdzenia"],
  "Резервный согласующий":["Backup approver","Zastępczy zatwierdzający"],
  "Эскалация от запуска (секунды)":["Escalation after start (seconds)","Eskalacja od uruchomienia (sekundy)"],
  "Результат проверки структуры":["Structure validation result","Wynik weryfikacji struktury"],
  "Редактирование правила":["Edit rule","Edycja reguły"],
  "Новое правило":["New rule","Nowa reguła"],
  "Изменить правило":["Edit rule","Edytuj regułę"],
  "Создать правило":["Create rule","Utwórz regułę"],
  "Взаимодействие создано (ручной запуск)":["Interaction created (manual run)","Utworzono interakcję (ręczne uruchomienie)"],
  "Сделка создана (автоматически)":["Deal created (automatic)","Utworzono szansę sprzedaży (automatycznie)"],
  "Сделка изменена (событие истории Sales)":["Deal changed (Sales history event)","Zmieniono szansę sprzedaży (zdarzenie historii Sales)"],
  "Ответственный, команда или очередь обращения изменены (связанное обращение)":["Case assignee, team or queue changed (linked case)","Zmieniono osobę, zespół lub kolejkę zgłoszenia (powiązane zgłoszenie)"],
  "Изменилась категория здоровья клиента (балл пересёк границу категории)":["Customer health band changed (score crossed band boundary)","Zmieniono kategorię kondycji klienta (wynik przekroczył próg)"],
  "Владелец задачи изменён (сотрудник или команда)":["Task owner changed (staff or team)","Zmieniono właściciela zadania (pracownik lub zespół)"],
  "Задача просрочена (автоматически)":["Task overdue (automatic)","Zadanie przeterminowane (automatycznie)"],
  "Порог просрочки (секунды после срока)":["Overdue threshold (seconds after deadline)","Próg przeterminowania (sekundy po terminie)"],
  "Выберите сотрудника":["Select staff member","Wybierz pracownika"],
  "Однократно или интервал секунд":["Once or seconds interval","Jednorazowo lub interwał sekund"],
  "Календарные дни":["Calendar days","Dni kalendarzowe"],
  "Календарные недели":["Calendar weeks","Tygodnie kalendarzowe"],
  "Календарные месяцы":["Calendar months","Miesiące kalendarzowe"],
  "Обычные секунды (UTC)":["Elapsed seconds (UTC)","Upływające sekundy (UTC)"],
  "Условия выполнения":["Execution conditions","Warunki wykonania"],
  "Отвязать и редактировать":["Unlink and edit","Odłącz i edytuj"],
  "Вид изменения (updated / moved / closed / reopened)":["Change type (updated / moved / closed / reopened)","Typ zmiany (updated / moved / closed / reopened)"],
  "Предыдущий статус (open / won / lost)":["Previous status (open / won / lost)","Poprzedni status (open / won / lost)"],
  "Новый статус (open / won / lost)":["New status (open / won / lost)","Nowy status (open / won / lost)"],
  "Предыдущий сотрудник (ID)":["Previous staff member (ID)","Poprzedni pracownik (ID)"],
  "Новый сотрудник (ID)":["New staff member (ID)","Nowy pracownik (ID)"],
  "Предыдущая команда (ID)":["Previous team (ID)","Poprzedni zespół (ID)"],
  "Новая команда (ID)":["New team (ID)","Nowy zespół (ID)"],
  "Предыдущая очередь обращения":["Previous case queue","Poprzednia kolejka zgłoszenia"],
  "Новая очередь обращения":["New case queue","Nowa kolejka zgłoszenia"],
  "Предыдущий тип владельца (actor / team)":["Previous owner kind (actor / team)","Poprzedni typ właściciela (actor / team)"],
  "Новый тип владельца (actor / team)":["New owner kind (actor / team)","Nowy typ właściciela (actor / team)"],
  "Итог (completed / partial / rejected / cancelled)":["Outcome (completed / partial / rejected / cancelled)","Wynik (completed / partial / rejected / cancelled)"],
  "Предыдущая категория (healthy / watch / at_risk)":["Previous band (healthy / watch / at_risk)","Poprzednia kategoria (healthy / watch / at_risk)"],
  "Новая категория (healthy / watch / at_risk)":["New band (healthy / watch / at_risk)","Nowa kategoria (healthy / watch / at_risk)"],
  "Предыдущий балл (0–100)":["Previous score (0–100)","Poprzednia ocena (0–100)"],
  "Новый балл (0–100)":["New score (0–100)","Nowa ocena (0–100)"],
  "Изменение балла (−100…100)":["Score change (−100…100)","Zmiana oceny (−100…100)"],
  "Изменение балла":["Score change","Zmiana oceny"],
  "Удалить условие":["Remove condition","Usuń warunek"],
  "Добавить И":["Add AND","Dodaj I"],
  "Добавить группу ИЛИ":["Add OR group","Dodaj grupę LUB"],
  "Согласование запуска":["Run approval","Zatwierdzanie uruchomienia"],
  "Последовательно, два согласующих":["Sequential, two approvers","Sekwencyjnie, dwóch zatwierdzających"],
  "Параллельно, два согласующих":["Parallel, two approvers","Równolegle, dwóch zatwierdzających"],
  "Выберите администратора":["Select administrator","Wybierz administratora"],
  "Достаточно одного одобрения (ANY)":["One approval is sufficient (ANY)","Wystarczy jedno zatwierdzenie (ANY)"],
  "Нет":["None","Brak"],
  "Активировать правило":["Activate rule","Aktywuj regułę"],
  "Сохранить новую версию":["Save new revision","Zapisz nową wersję"],
  "Опубликовать правило":["Publish rule","Opublikuj regułę"],
  "Сохранить черновик":["Save draft","Zapisz wersję roboczą"],
  "Проверить структуру и зависимости":["Validate structure and dependencies","Sprawdź strukturę i zależności"],
  "Подготовить тест черновика":["Prepare draft test","Przygotuj test wersji roboczej"],
  "Отмена":["Cancel","Anuluj"],
  "Срок должен быть от 0 до 31536000 секунд":["Deadline must be 0 to 31536000 seconds","Termin musi wynosić od 0 do 31536000 sekund"],
  "Ожидание должно быть от 0 до 31536000 секунд":["Wait must be 0 to 31536000 seconds","Oczekiwanie musi wynosić od 0 do 31536000 sekund"],
  "Число попыток: 0–5, начальная задержка: 0–3600 секунд; 0 — по умолчанию":["Attempts: 0–5, initial delay: 0–3600 seconds; 0 — default","Próby: 0–5, początkowe opóźnienie: 0–3600 sekund; 0 — domyślnie"],
  "Выберите разных согласующих и допустимые сроки ожидания и истечения.":["Select different approvers and valid wait and expiry times.","Wybierz różnych zatwierdzających oraz prawidłowe czasy oczekiwania i wygaśnięcia."],
  "Эскалация: отдельный администратор и срок до истечения согласования.":["Escalation: separate administrator and a deadline before approval expiry.","Eskalacja: osobny administrator i termin przed wygaśnięciem zatwierdzenia."],
  "Заполните условия совместимыми идентификаторами, положительными версиями или баллами от 0 до 100.":["Enter compatible identifiers, positive versions or scores from 0 to 100.","Wprowadź zgodne identyfikatory, dodatnie wersje lub oceny od 0 do 100."],
  "Выберите клиента для задачи по результату импорта.":["Select an account for the import outcome task.","Wybierz klienta dla zadania wyniku importu."],
  "Выберите клиента, укажите дату UTC с Z или местное время с секундами и допустимый интервал повторения.":["Select an account, enter a UTC date with Z or local time with seconds and a valid repeat interval.","Wybierz klienta, podaj datę UTC z Z lub czas lokalny z sekundami oraz prawidłowy interwał."],
  "Календарный интервал: 1–120, количество дат: 1–256.":["Calendar interval: 1–120, number of dates: 1–256.","Interwał kalendarzowy: 1–120, liczba dat: 1–256."],
  "Группы объединяются через ИЛИ, условия внутри группы — через И. Неизвестный факт не разрешает действие.":["Groups use OR, conditions within a group use AND. An unknown fact does not authorize an action.","Grupy łączy LUB, warunki w grupie łączy I. Nieznany fakt nie zezwala na działanie."],
  "Одна задача на каждый эпизод просрочки. Перенос срока создаёт новый эпизод; редактирование правила само по себе не повторяет запуск. Завершённые задачи не запускают правило.":["One task per overdue episode. Rescheduling creates a new episode; editing the rule alone does not repeat the run. Completed tasks do not trigger the rule.","Jedno zadanie na epizod opóźnienia. Zmiana terminu tworzy nowy epizod; sama edycja reguły nie powtarza uruchomienia. Ukończone zadania nie uruchamiają reguły."],
  "Если местное время пропущено или повторяется при переходе часов, сервер отклоняет всю серию. Выберите однозначное время.":["If local time is skipped or repeated during a clock change, the server rejects the entire series. Choose an unambiguous time.","Jeśli czas lokalny jest pominięty lub powtórzony przy zmianie czasu, serwer odrzuca całą serię. Wybierz jednoznaczny czas."],
  "Условия по числовому баллу проверяются только при изменении категории здоровья; изменение балла внутри одной категории не является событием.":["Numeric score conditions are evaluated only on health band changes; a score change within a band is not an event.","Warunki oceny liczbowej są sprawdzane tylko przy zmianie kategorii kondycji; zmiana oceny w jednej kategorii nie jest zdarzeniem."],
  "Если выбранный сотрудник не принял решение, оно будет передано резервному согласующему после указанного срока. Срок истечения не продлевается; одобрение по-прежнему необходимо.":["If the selected staff member has not decided, the decision is transferred to the backup approver after the specified time. Expiry is unchanged; approval remains required.","Jeśli wybrany pracownik nie podjął decyzji, po wskazanym czasie zostanie ona przekazana zastępcy. Termin wygaśnięcia nie zmienia się; zatwierdzenie nadal jest wymagane."],
  "Проверены зависимости активного правила.":["Active rule dependencies have been checked.","Sprawdzono zależności aktywnej reguły."],
  "Правило будет отключено; права исполнителя и согласующих повторно проверяются при активации.":["The rule will be disabled; assignee and approver authority is checked again on activation.","Reguła będzie wyłączona; uprawnienia wykonawcy i zatwierdzających zostaną ponownie sprawdzone przy aktywacji."],
  "Публикация повторно проверит исходную версию и зависимости. Тест события выполняется отдельно.":["Publication rechecks the base revision and dependencies. Event testing is separate.","Publikacja ponownie sprawdza wersję bazową i zależności. Test zdarzenia jest osobny."],
  "Исходная группа недоступна, несовместима или отличается от закреплённой версии.":["The source group is unavailable, incompatible or differs from the pinned revision.","Grupa źródłowa jest niedostępna, niezgodna lub różni się od przypiętej wersji."],
  "Слишком много условий: не более 16 ветвей, 16 условий в ветви и 64 условий всего.":["Too many conditions: at most 16 branches, 16 per branch and 64 total.","Za dużo warunków: maksymalnie 16 gałęzi, 16 na gałąź i 64 łącznie."],
  "Закреплённый рабочий календарь недоступен или срок вне его расчётного горизонта. Проверьте версию календаря; этот запуск не будет выполнен.":["The pinned business calendar is unavailable or the deadline is outside its horizon. Check the calendar revision; this run will not execute.","Przypięty kalendarz roboczy jest niedostępny lub termin wykracza poza zakres obliczeń. Sprawdź wersję kalendarza; uruchomienie nie zostanie wykonane."],
  "Исходные снимки здоровья клиента не подтверждены. Проверьте историю Customer Success.":["Source health snapshots are unconfirmed. Check Customer Success history.","Migawki kondycji klienta nie są potwierdzone. Sprawdź historię Customer Success."],
  "Исходное изменение владельца задачи не подтверждено. Проверьте историю задачи.":["The source task owner change is unconfirmed. Check task history.","Zmiana właściciela zadania nie jest potwierdzona. Sprawdź historię zadania."],
  "Исходное событие назначения обращения не подтверждено. Проверьте историю обращения.":["The source case assignment is unconfirmed. Check case history.","Zdarzenie przypisania zgłoszenia nie jest potwierdzone. Sprawdź historię zgłoszenia."],
  "Местное время или часовой пояс недопустимы. Укажите однозначное время для всех дат серии.":["Invalid local time or time zone. Specify an unambiguous time for all dates.","Nieprawidłowy czas lokalny lub strefa czasowa. Podaj jednoznaczny czas dla wszystkich dat serii."],
  "Недопустимый календарный интервал, количество или сочетание параметров расписания.":["Invalid calendar interval, count or schedule parameter combination.","Nieprawidłowy interwał, liczba lub kombinacja ustawień harmonogramu."],
  "Такт расписания не соответствует закреплённой версии правила или клиенту.":["The scheduled occurrence does not match the pinned rule revision or account.","Termin harmonogramu nie odpowiada przypiętej wersji reguły lub klientowi."],
  "Исходная задача завершена или перенесена до создания результата.":["The source task was completed or rescheduled before result creation.","Zadanie źródłowe ukończono lub przełożono przed utworzeniem wyniku."],
  "Сервис создания задач временно недоступен. Запуск будет повторён.":["Task creation is temporarily unavailable. The run will be retried.","Tworzenie zadań jest tymczasowo niedostępne. Uruchomienie zostanie ponowione."],
  "Исполнитель больше не активен или не имеет доступа.":["The assignee is no longer active or lacks access.","Osoba odpowiedzialna nie jest już aktywna lub nie ma dostępu."],
  "Схема процесса":["Process diagram","Schemat procesu"],
  "Связи действий":["Action connections","Połączenia działań"],
  "Добавить задачу в схему":["Add task to diagram","Dodaj zadanie do schematu"],
  "Перетащите предшествующее действие на другое или выберите его из списка. Связи проверяются сервером перед публикацией.":["Drag a predecessor onto another action or select it from the list. The server validates links before publication.","Przeciągnij poprzednika na inne działanie lub wybierz go z listy. Serwer sprawdza połączenia przed publikacją."],
  "Действие графа":["Graph action","Działanie grafu"],
  "Добавить предшественника":["Add predecessor","Dodaj poprzednika"],
  "Удалить связь":["Remove connection","Usuń połączenie"],
  "Нет предшественников":["No predecessors","Brak poprzedników"],
  "Предшественники":["Predecessors","Poprzedniki"],
  "Изменить параметры действия":["Edit action settings","Edytuj ustawienia działania"],
  "Ключ ещё не задан":["Key not set","Nie ustawiono klucza"],
  "Неподтверждённая ссылка":["Unresolved reference","Nierozpoznane odwołanie"],
  "Будет активным после публикации":["Active after publication","Aktywny po publikacji"],
  "Будет отключён после публикации":["Disabled after publication","Wyłączony po publikacji"],
  "Нажмите узел, чтобы изменить его параметры. Схема отражает штатный исполняемый процесс, не отдельную программу.":["Select a node to edit its settings. The diagram represents the native executable process, not a separate program.","Wybierz węzeł, aby edytować ustawienia. Schemat przedstawia wykonywalny proces, a nie osobny program."],
  "Палитра узлов":["Node palette","Paleta węzłów"],
  "Добавить ветвь условий":["Add condition branch","Dodaj gałąź warunków"],
  "Добавить ожидание":["Add wait","Dodaj oczekiwanie"],
  "Добавить согласование":["Add approval","Dodaj zatwierdzanie"],
  "Узел события":["Event node","Węzeł zdarzenia"],
  "Узел решения":["Decision node","Węzeł decyzji"],
  "Без дополнительных условий":["No additional conditions","Bez dodatkowych warunków"],
  "Ветвь ИЛИ":["OR branch","Gałąź LUB"],
  "условий И":["AND conditions","warunków I"],
  "Условия ветви":["Branch conditions","Warunki gałęzi"],
  "Источник":["Source","Źródło"],
  "Копировать ветвь":["Copy branch","Kopiuj gałąź"],
  "Удалить ветвь":["Remove branch","Usuń gałąź"],
  "Название задачи ветви":["Branch task title","Tytuł zadania gałęzi"],
  "Приоритет задачи ветви":["Branch task priority","Priorytet zadania gałęzi"],
  "Ответственный действия":["Action assignee","Odpowiedzialny za działanie"],
  "Операция владельца":["Owner operation","Operacja właściciela"],
  "Действия шаблона":["Template actions","Działania szablonu"],
  "Граф закреплён за версией шаблона. Отвяжите шаблон для редактирования.":["The graph is pinned to the template version. Detach the template to edit.","Graf jest przypięty do wersji szablonu. Odłącz szablon, aby edytować. "],
  "Ждать завершения предыдущих задач":["Wait for predecessor tasks to be completed","Czekaj na ukończenie poprzednich zadań"],
  "Достаточно завершения любой предыдущей задачи":["Any predecessor completion is sufficient","Wystarczy ukończenie dowolnego poprzedniego zadania"],
  "Условие завершения выполнено":["Completion condition satisfied","Warunek ukończenia spełniony"],
  "Условие завершения ещё не выполнено":["Completion condition still pending","Warunek ukończenia nie został jeszcze spełniony"],
  "Незавершённые предыдущие задачи":["Unfinished predecessor tasks","Nieukończone poprzednie zadania"],
  "Все предыдущие задачи должны быть созданы и подтверждены. Остальные задачи не отменяются.":["All predecessor tasks must be created and confirmed. Remaining tasks are not cancelled.","Wszystkie poprzednie zadania muszą zostać utworzone i potwierdzone. Pozostałe zadania nie są anulowane."],
  "Ожидает завершения задач":["Waiting for task completion","Oczekuje na ukończenie zadań"],
  "После выполнения предыдущих задач процесс продолжится автоматически.":["The process resumes automatically after predecessor tasks are completed.","Proces wznowi się automatycznie po ukończeniu poprzednich zadań."],
  "Срок задачи ветви (секунды)":["Branch task deadline (seconds)","Termin zadania gałęzi (sekundy)"],
  "Напоминание ветви (секунды; пусто — как в правиле, 0 — отключить)":["Branch reminder (seconds; blank = inherit, 0 = disable)","Przypomnienie gałęzi (sekundy; puste = dziedzicz, 0 = wyłącz)"],
  "Напоминание ветви должно быть целым числом от 0 до 31 536 000.":["Branch reminder must be an integer from 0 to 31,536,000.","Przypomnienie gałęzi musi być liczbą całkowitą od 0 do 31 536 000."],
  "Задержка повтора ветви (0 — как в правиле)":["Branch retry delay (0 — inherit rule)","Opóźnienie ponowienia gałęzi (0 — z reguły)"],
  "Базовая задержка повтора":["Base retry delay","Podstawowe opóźnienie ponowienia"],
  "Лимит попыток ветви (0 — как в правиле)":["Branch attempt cap (0 — inherit rule)","Limit prób gałęzi (0 — z reguły)"],
  "Лимит попыток действия":["Action attempt cap","Limit prób działania"],
  "Лимит попыток ветви: от 0 до 5.":["Branch attempt cap: 0 to 5.","Limit prób gałęzi: od 0 do 5."],
  "Задержка повтора ветви: от 0 до 3600 секунд.":["Branch retry delay: 0 to 3600 seconds.","Opóźnienie ponowienia gałęzi: od 0 do 3600 sekund."],
  "Срок ветви: положительное число до 31536000 и не меньше напоминания.":["Branch deadline: positive integer up to 31536000, not shorter than the reminder.","Termin gałęzi: dodatnia liczba całkowita do 31536000, nie krótsza niż przypomnienie."],
  "Как в правиле":["Inherit rule","Jak w regule"],
  "Выполняется действие первой совпавшей ветви; пустые параметры наследуются из правила.":["The first matching branch selects the action; empty fields inherit from the rule.","Pierwsza pasująca gałąź wybiera działanie; puste pola są dziedziczone z reguły."],
  "Переместить ветвь":["Move branch","Przenieś gałąź"],
  "раньше":["earlier","wcześniej"],
  "позже":["later","później"],
  "Перетащите ветвь или используйте кнопки перемещения. Порядок проверок сохраняется; логика И/ИЛИ не меняется.":["Drag a branch or use the move buttons. Check order is preserved; AND/OR logic is unchanged.","Przeciągnij gałąź lub użyj przycisków przenoszenia. Kolejność sprawdzania jest zachowana; logika I/LUB pozostaje bez zmian."],
  "Совпадение → продолжить":["Match → continue","Spełnione → kontynuuj"],
  "Ложь или неизвестно → без действия":["False or unknown → no action","Fałsz lub nieznane → bez działania"],
  "Условия допуска к исполнению (все применимые ограничения)":["Execution gates (all applicable constraints)","Warunki dopuszczenia do wykonania (wszystkie obowiązujące ograniczenia)"],
  "Узел ожидания":["Wait node","Węzeł oczekiwania"],
  "сек.":["sec.","s"],
  "Без отдельного ожидания":["No separate wait","Bez osobnego oczekiwania"],
  "Узел согласования":["Approval node","Węzeł zatwierdzania"],
  "Без согласования":["No approval","Bez zatwierdzania"],
  "Один согласующий":["One approver","Jeden zatwierdzający"],
  "Последовательное согласование":["Sequential approval","Zatwierdzanie sekwencyjne"],
  "Параллельное согласование":["Parallel approval","Zatwierdzanie równoległe"],
  "Первый согласующий не выбран":["First approver not selected","Nie wybrano pierwszego zatwierdzającego"],
  "Второй согласующий не выбран":["Second approver not selected","Nie wybrano drugiego zatwierdzającego"],
  "Объединение ANY: одного достаточно":["ANY join: one is sufficient","Połączenie ANY: wystarczy jeden"],
  "Объединение ALL: оба обязательны":["ALL join: both required","Połączenie ALL: wymagani obaj"],
  "Последовательное одобрение":["Sequential approval","Zatwierdzanie sekwencyjne"],
  "Одно одобрение":["Single approval","Jedno zatwierdzenie"],
  "Отклонение или истечение → без действия":["Rejection or expiry → no action","Odrzucenie lub wygaśnięcie → bez działania"],
  "Узел действия: создать задачу":["Action node: create task","Węzeł działania: utwórz zadanie"],
  "Укажите название задачи":["Enter task title","Wpisz tytuł zadania"],
  "Настроить повторы":["Configure retries","Skonfiguruj ponowienia"],
  "Не более {n} попыток с исходной квитанцией.":["At most {n} attempts with the original receipt.","Maksymalnie {n} prób z pierwotnym potwierdzeniem."],
  "Другие действия и произвольные связи не поддерживаются текущим механизмом исполнения. Повтор — штатная ограниченная попытка, а не произвольный цикл.":["Other actions and arbitrary connections are not supported by the current runtime. A retry is a bounded native attempt, not an arbitrary loop.","Inne działania i dowolne połączenia nie są obsługiwane przez bieżący mechanizm wykonawczy. Ponowienie jest ograniczoną próbą, a nie dowolną pętlą."],
  "Взаимодействие создано":["Interaction created","Utworzono interakcję"],
  "Сделка создана":["Deal created","Utworzono szansę sprzedaży"],
  "Сделка изменена":["Deal changed","Zmieniono szansę sprzedaży"],
  "Назначение обращения изменено":["Case assignment changed","Zmieniono przypisanie zgłoszenia"],
  "Изменилась категория здоровья клиента":["Customer health band changed","Zmieniono kategorię kondycji klienta"],
  "Владелец задачи изменён":["Task owner changed","Zmieniono właściciela zadania"],
  "Задача просрочена":["Task overdue","Zadanie przeterminowane"],
  "Расписание":["Schedule","Harmonogram"],
  "Итог импорта данных":["Data import outcome","Wynik importu danych"],
  "Неизвестный источник":["Unknown source","Nieznane źródło"],
  "Клиент":["Account","Klient"],
  "ID сделки":["Deal ID","ID szansy sprzedaży"],
  "Версия источника":["Source version","Wersja źródła"],
  "Вид изменения":["Change type","Typ zmiany"],
  "Предыдущий этап":["Previous stage","Poprzedni etap"],
  "Новый этап":["New stage","Nowy etap"],
  "Предыдущий статус":["Previous status","Poprzedni status"],
  "Новый статус":["New status","Nowy status"],
  "Предыдущая категория":["Previous band","Poprzednia kategoria"],
  "Новая категория":["New band","Nowa kategoria"],
  "Предыдущий балл":["Previous score","Poprzednia ocena"],
  "Новый балл":["New score","Nowa ocena"],
  "Предыдущая очередь":["Previous queue","Poprzednia kolejka"],
  "Новая очередь":["New queue","Nowa kolejka"],
  "Предыдущий тип владельца":["Previous owner kind","Poprzedni typ właściciela"],
  "Новый тип владельца":["New owner kind","Nowy typ właściciela"],
  "Предыдущий сотрудник":["Previous staff member","Poprzedni pracownik"],
  "Новый сотрудник":["New staff member","Nowy pracownik"],
  "Предыдущая команда":["Previous team","Poprzedni zespół"],
  "Новая команда":["New team","Nowy zespół"],
  "Итог импорта":["Import outcome","Wynik importu"],
  "Успешные строки":["Successful rows","Poprawne wiersze"],
  "Отклонённые строки":["Rejected rows","Odrzucone wiersze"],
  "Всего строк":["Total rows","Wszystkie wiersze"],
  "Обработано строк":["Rows processed","Przetworzone wiersze"],
  "Не обработано строк":["Unprocessed rows","Nieprzetworzone wiersze"],
  "Доля отклонённых строк (10000 = 100%)":["Invalid row share (10000 = 100%)","Udział odrzuconych wierszy (10000 = 100%)"],
  "Доля успешных строк (10000 = 100%)":["Successful row share (10000 = 100%)","Udział poprawnych wierszy (10000 = 100%)"],
  "День недели такта UTC (1 — пн, 7 — вс)":["UTC occurrence weekday (1 Mon, 7 Sun)","Dzień tygodnia taktu UTC (1 pn, 7 nd)"],
  "Час такта UTC (0–23)":["UTC occurrence hour (0–23)","Godzina taktu UTC (0–23)"],
  "Местный день недели такта (1 — пн, 7 — вс)":["Local occurrence weekday (1 Mon, 7 Sun)","Lokalny dzień tygodnia taktu (1 pn, 7 nd)"],
  "Местный час такта (0–23)":["Local occurrence hour (0–23)","Lokalna godzina taktu (0–23)"],
  "Равно":["Equals","Równe"],
  "Не равно":["Not equal","Różne"],
  "Не меньше":["At least","Co najmniej"],
  "Не больше":["At most","Co najwyżej"],
  "Отсутствует":["Missing","Brak"],
  "Присутствует":["Present","Obecne"],
  "Истина":["True","Prawda"],
  "Ложь":["False","Fałsz"],
  "НЕ":["NOT","NIE"],
  "Значение не задано":["Value not set","Nie ustawiono wartości"],
  "Неизвестный факт":["Unknown fact","Nieznany fakt"],
  "Неизвестное сравнение":["Unknown comparison","Nieznane porównanie"],
  "Условия выполнены":["Conditions matched","Warunki spełnione"],
  "Условия не выполнены":["Conditions not matched","Warunki niespełnione"],
  "Недостаточно данных":["Insufficient data","Za mało danych"],
  "Условия не оценивались":["Conditions not evaluated","Nie oceniono warunków"],
  "Пошаговая трасса симуляции":["Step-by-step simulation trace","Ślad symulacji krok po kroku"],
  "Результаты одного ответа сервера. Переключение шагов не повторяет запрос.":["Results from one server response. Changing steps does not repeat the request.","Wyniki jednej odpowiedzi serwera. Zmiana kroku nie ponawia żądania."],
  "Шаг {n} из {total}:":["Step {n} of {total}:","Krok {n} z {total}:"],
  "Предыдущий шаг":["Previous step","Poprzedni krok"],
  "Следующий шаг":["Next step","Następny krok"],
  "версия правила":["rule version","wersja reguły"],
  "Синтетический вход":["Synthetic input","Dane syntetyczne"],
  "Доступная исходная запись":["Accessible source record","Dostępny rekord źródłowy"],
  "Правило отключено":["Rule disabled","Reguła wyłączona"],
  "Источник не подходит":["Source ineligible","Źródło nie spełnia wymagań"],
  "Источник принят для оценки":["Source eligible for evaluation","Źródło przyjęte do oceny"],
  "Группа":["Group","Grupa"],
  "Условие":["Condition","Warunek"],
  "План действия":["Action plan","Plan działania"],
  "Запланировано создание задачи:":["Task creation planned:","Zaplanowano utworzenie zadania:"],
  "Действие не планируется.":["No action planned.","Nie zaplanowano działania."],
  "Ожидание:":["Wait:","Oczekiwanie:"],
  "нужно согласование":["approval required","wymagane zatwierdzenie"],
  "без согласования":["no approval","bez zatwierdzania"],
  "Согласование всего графа:":["Approval of the entire graph:","Zatwierdzenie całego grafu:"],
  "Эффект отсутствует.":["No effect.","Brak skutku."],
  "Проверка полномочий и зависимостей приведена выше. Ни один шаг исполнения не выполнен.":["Authority and dependencies are shown above. No execution step has been performed.","Uprawnienia i zależności pokazano powyżej. Nie wykonano żadnego kroku procesu."],
  "группа":["group","grupa"],
  "Задача подтверждена":["Task confirmed","Zadanie potwierdzone"],
  "Готово к повтору":["Ready to retry","Gotowe do ponowienia"],
  "Повторяется только сохранённое намерение.":["Only the stored intent is retried.","Ponawiane jest wyłącznie zapisane żądanie."],
  "Условие не выполнено":["Condition not met","Warunek niespełniony"],
  "Решение сохранено; задача не создаётся.":["Decision stored; no task is created.","Decyzja zapisana; zadanie nie powstanie."],
  "Неизвестный факт не разрешает выполнение. Решение сохранено.":["An unknown fact does not authorize execution. Decision stored.","Nieznany fakt nie zezwala na wykonanie. Decyzja zapisana."],
  "Полномочие отозвано":["Authority revoked","Uprawnienie cofnięte"],
  "Полномочие автора закреплённой версии или инициатора отложенного запуска больше недействительно. Отмените запуск; для новых источников опубликуйте правило от действующего администратора.":["The pinned revision author or deferred run initiator no longer has authority. Cancel the run; publish a rule as an active administrator for new sources.","Autor przypiętej wersji lub inicjator odroczonego uruchomienia utracił uprawnienie. Anuluj uruchomienie; dla nowych źródeł opublikuj regułę jako aktywny administrator."],
  "Ожидает ответственного":["Waiting for assignee","Oczekuje na osobę odpowiedzialną"],
  "Ответственный неактивен. Восстановите доступ и обновите историю.":["The assignee is inactive. Restore access and refresh history.","Osoba odpowiedzialna jest nieaktywna. Przywróć dostęp i odśwież historię."],
  "Исполнение прекращено":["Execution stopped","Wykonanie zatrzymane"],
  "Автоматизация приостановлена":["Automation paused","Automatyzacja wstrzymana"],
  "Исполнение новых действий отключено в настройках организации. Сверка исходных квитанций доступна.":["New effects are disabled in workspace settings. Original receipt reconciliation remains available.","Nowe działania są wyłączone w ustawieniach organizacji. Uzgadnianie pierwotnych potwierdzeń jest dostępne."],
  "Правило было отключено после запуска. Новая задача по этому запуску запрещена.":["The rule was disabled after the run started. A new task is prohibited for this run.","Regułę wyłączono po uruchomieniu. Nie można utworzyć nowego zadania dla tego uruchomienia."],
  "Требуется сверка подтверждения":["Receipt reconciliation required","Wymagane uzgodnienie potwierdzenia"],
  "Найдено возможное подтверждение Task. Rust сверит исходное намерение без новой задачи.":["A possible Task receipt was found. The server will reconcile the original intent without creating a new task.","Znaleziono możliwe potwierdzenie zadania. Serwer uzgodni pierwotne żądanie bez tworzenia nowego zadania."],
  "Выполняется":["Executing","W trakcie wykonywania"],
  "Ожидает лимита частоты":["Waiting for rate limit","Oczekuje na limit częstotliwości"],
  "Лимит частоты достигнут. Запуск сохранён, попытка не израсходована. Обновите историю позже.":["Rate limit reached. The run is stored; no attempt is consumed. Refresh history later.","Osiągnięto limit częstotliwości. Uruchomienie zapisano; próba nie została wykorzystana. Odśwież historię później."],
  "Ожидает свободной ёмкости":["Waiting for execution capacity","Oczekuje na wolne miejsce wykonania"],
  "Лимит одновременных попыток достигнут. Запуск сохранён, попытка не израсходована. После освобождения места обновите историю.":["Concurrent attempt limit reached. The run is stored; no attempt is consumed. Refresh history when capacity is available.","Osiągnięto limit równoczesnych prób. Uruchomienie zapisano; próba nie została wykorzystana. Odśwież historię po zwolnieniu miejsca."],
  "Другой запрос владеет временным правом исполнения.":["Another request holds the execution lease.","Inne żądanie ma tymczasowe prawo wykonania."],
  "Ожидает срока":["Waiting until due","Oczekuje na termin"],
  "Сохранённое намерение продолжится по Cron после указанного срока.":["Cron will resume the stored intent after the specified time.","Cron wznowi zapisane żądanie po wskazanym terminie."],
  "Действие отклонено":["Action rejected","Działanie odrzucone"],
  "Исходный владелец отклонил намерение. Автоматический повтор запрещён; проверьте причину.":["The original owner rejected the intent. Automatic retry is prohibited; check the reason.","Właściciel odrzucił żądanie. Automatyczne ponowienie jest zabronione; sprawdź przyczynę."],
  "Пауза перед повтором":["Retry backoff","Przerwa przed ponowieniem"],
  "Обновите историю после наступления срока следующей попытки.":["Refresh history after the next attempt becomes due.","Odśwież historię po nadejściu terminu kolejnej próby."],
  "Лимит попыток исчерпан":["Attempt limit reached","Wyczerpano limit prób"],
  "Новые попытки запрещены; подтверждение уже выполненной задачи может быть восстановлено.":["New attempts are prohibited; an existing task receipt can still be recovered.","Nowe próby są zabronione; nadal można odzyskać potwierdzenie wykonanego zadania."],
  "Запуск отменён":["Run cancelled","Uruchomienie anulowane"],
  "Оставшиеся действия остановлены. Уже созданные задачи и их квитанции сохранены.":["Remaining actions stopped. Previously created tasks and receipts are retained.","Pozostałe działania zatrzymano. Utworzone zadania i ich potwierdzenia zachowano."],
  "Отмена остановит оставшиеся действия, но не удалит уже созданные задачи.":["Cancellation stops remaining actions but does not delete previously created tasks.","Anulowanie zatrzyma pozostałe działania, ale nie usunie utworzonych zadań."],
  "Новая задача по этому запуску запрещена.":["A new task is prohibited for this run.","Nie można utworzyć nowego zadania dla tego uruchomienia."],
  "Согласование и ожидание":["Approval and waiting","Zatwierdzanie i oczekiwanie"],
  "Задача ещё не создана. Решение и срок проверяет сервер.":["No task has been created. The server checks the decision and timing.","Zadanie nie zostało utworzone. Serwer sprawdza decyzję i termin."],
  "Источник изменился":["Source changed","Źródło uległo zmianie"],
  "Исходная задача была завершена или перенесена до создания результата. Повтор запрещён.":["The source task was completed or rescheduled before the result was created. Retry is prohibited.","Zadanie źródłowe ukończono lub przełożono przed utworzeniem wyniku. Ponowienie jest zabronione."],
  "Состояние неизвестно":["Unknown state","Nieznany stan"],
  "Обновите историю перед продолжением.":["Refresh history before continuing.","Odśwież historię przed kontynuowaniem."],
  "Управление активностью правила":["Rule activation controls","Zarządzanie aktywnością reguły"],
  "Приостановить правило":["Suspend rule","Wstrzymaj regułę"],
  "Возобновить правило":["Resume rule","Wznów regułę"],
  "Вывести правило из эксплуатации":["Retire rule","Wycofaj regułę"],
  "Подтвердить вывод из эксплуатации":["Confirm retirement","Potwierdź wycofanie"],
  "Выведено из эксплуатации":["Retired","Wycofana"],
  "Архив черновиков выведенного правила":["Retired rule draft archive","Archiwum wersji roboczych wycofanej reguły"],
  "Правило нельзя снова активировать. История сохраняется; для новой работы создайте клон.":["This rule cannot be reactivated. History is preserved; clone it to start new work.","Nie można ponownie aktywować reguły. Historia pozostaje; utwórz klon, aby rozpocząć nową pracę."],
  "Подтверждение изменения активности":["Confirm activation change","Potwierdzenie zmiany aktywności"],
  "Новые запуски по этому правилу будут запрещены. Незавершённые запуски не получают новых прав; уже записанные квитанции доступны для восстановления.":["New runs will be blocked. Unfinished runs gain no new authority; existing receipts remain recoverable.","Nowe uruchomienia zostaną zablokowane. Niedokończone uruchomienia nie zyskają nowych uprawnień; istniejące potwierdzenia można odzyskać."],
  "Новая версия будет активна после проверки полномочий и зависимостей.":["The new revision will be active after authority and dependency checks.","Nowa wersja będzie aktywna po sprawdzeniu uprawnień i zależności."],
  "Будет опубликована новая версия на основе версии {n} без изменения остальных настроек. Сохранённые черновики могут потребовать переноса на новую основу.":["A new revision based on version {n} will be published without changing other settings. Saved drafts may need rebasing.","Zostanie opublikowana nowa wersja na podstawie wersji {n}, bez zmiany pozostałych ustawień. Zapisane wersje robocze mogą wymagać przeniesienia na nową podstawę."],
  "Подтвердить приостановку":["Confirm suspension","Potwierdź wstrzymanie"],
  "Подтвердить возобновление":["Confirm resumption","Potwierdź wznowienie"],
  "Не изменять активность":["Keep current activation","Nie zmieniaj aktywności"],
  "История шагов и попыток":["Step and attempt history","Historia kroków i prób"],
  "Неизвестный шаг":["Unknown step","Nieznany krok"],
  "Намерение сохранено":["Intent stored","Zapisano zamiar"],
  "Ожидание срока":["Waiting until due","Oczekiwanie na termin"],
  "Ожидание завершено":["Wait released","Zakończono oczekiwanie"],
  "Попытка начата":["Attempt started","Rozpoczęto próbę"],
  "Аренда истекла":["Execution lease expired","Wygasła dzierżawa wykonania"],
  "Повторяемая ошибка":["Retryable error","Błąd umożliwiający ponowienie"],
  "Подтверждение неизвестно":["Confirmation unknown","Potwierdzenie nieznane"],
  "Источник изменён":["Source changed","Zmieniono źródło"],
  "Условие ложно":["Condition false","Warunek fałszywy"],
  "Факт неизвестен":["Fact unknown","Fakt nieznany"],
  "Согласование передано":["Approval delegated","Przekazano zatwierdzenie"],
  "Согласовано":["Approved","Zatwierdzono"],
  "Отклонено":["Rejected","Odrzucono"],
  "Эскалация согласования":["Approval escalated","Eskalowano zatwierdzenie"],
  "Срок согласования истёк":["Approval expired","Termin zatwierdzenia upłynął"],
  "Следующая попытка":["Next attempt","Następna próba"],
  "Не ранее":["Not before","Nie wcześniej niż"],
  "Версия":["Version","Wersja"],
  "Запрос":["Request","Żądanie"],
  "Попыток исполнения: {attempt} из {limit}":["Execution attempts: {attempt} of {limit}","Próby wykonania: {attempt} z {limit}"],
  "Следующий такт Cron автоматически сверит исходный Task receipt и продолжит тот же запуск.":["The next Cron tick will reconcile the original Task receipt and resume the same run.","Kolejny cykl Cron uzgodni pierwotne potwierdzenie zadania i wznowi to samo uruchomienie."],
  "Task receipt":["Task receipt","Potwierdzenie zadania"],
  "История автоматизации":["Automation history","Historia automatyzacji"],
  "Открыт точный исходный запуск.":["Opened the exact original run.","Otwarto dokładne pierwotne uruchomienie."],
  "Запуски":["Runs","Uruchomienia"],
  "Фильтр по правилу:":["Rule filter:","Filtr reguły:"],
  "Сбросить":["Reset","Resetuj"],
  "Статус запуска":["Run status","Stan uruchomienia"],
  "Все запуски":["All runs","Wszystkie uruchomienia"],
  "Незавершённые":["Pending","Niezakończone"],
  "Подтверждённые":["Committed","Potwierdzone"],
  "Отменённые":["Cancelled","Anulowane"],
  "Без действия":["No action","Bez działania"],
  "Закреплённая версия правила":["Pinned rule revision","Przypięta wersja reguły"],
  "Укажите положительный целый номер версии.":["Enter a positive integer revision number.","Podaj dodatni całkowity numer wersji."],
  "Сводка запусков":["Run summary","Podsumowanie uruchomień"],
  "Только с ошибками в истории":["Only runs with historical errors","Tylko uruchomienia z błędami w historii"],
  "Сводка по выбранному правилу и фильтрам":["Summary for selected rule and filters","Podsumowanie wybranej reguły i filtrów"],
  "Сводка по всем правилам и фильтрам":["Summary for all rules and filters","Podsumowanie wszystkich reguł i filtrów"],
  "Дата создания с (UTC)":["Created from (UTC)","Data utworzenia od (UTC)"],
  "Дата создания до, не включая (UTC)":["Created before, exclusive (UTC)","Data utworzenia przed, bez tej daty (UTC)"],
  "Выберите обе даты в правильном порядке.":["Select both dates in chronological order.","Wybierz obie daty w kolejności chronologicznej."],
  "Для сводки по всем правилам выберите период до 31 дня.":["For a summary across all rules, select a period of up to 31 days.","Aby podsumować wszystkie reguły, wybierz okres do 31 dni."],
  "Всего запусков":["Total runs","Wszystkie uruchomienia"],
  "Подтверждено":["Committed","Potwierdzono"],
  "Отменено":["Cancelled","Anulowano"],
  "Попыток исполнения":["Execution attempts","Próby wykonania"],
  "С текущим кодом ошибки":["With current error code","Z bieżącym kodem błędu"],
  "Ошибок исполнения в истории":["Historical execution errors","Historyczne błędy wykonania"],
  "Запусков с ошибками в истории":["Runs with historical errors","Uruchomienia z błędami w historii"],
  "Подтверждено после ошибки":["Committed after error","Potwierdzono po błędzie"],
  "Среднее время до подтверждения (мс)":["Mean time to commit (ms)","Średni czas do potwierdzenia (ms)"],
  "Максимальное время до подтверждения (мс)":["Maximum time to commit (ms)","Maksymalny czas do potwierdzenia (ms)"],
  "Самый ранний незавершённый запуск":["Oldest pending run","Najstarsze niezakończone uruchomienie"],
  "Обновить историю":["Refresh history","Odśwież historię"],
  "Запусков пока нет.":["No runs yet.","Brak uruchomień."],
  "Причина последней попытки:":["Last attempt reason:","Przyczyna ostatniej próby:"],
  "Восстановить исходный запуск":["Recover original run","Odzyskaj pierwotne uruchomienie"],
  "Отменить исходный запуск":["Cancel original run","Anuluj pierwotne uruchomienie"],
  "Открыть созданную задачу":["Open created task","Otwórz utworzone zadanie"],
};
function processText(locale:string,source:string,parameters:Record<string,string>={}):string{
  const variants=processTranslations[source];
  const text=(locale==="en-GB"?variants?.[0]:locale==="pl-PL"?variants?.[1]:undefined)??source;
  return text.replace(/\{([a-z]+)\}/g,(_,name:string)=>parameters[name]??"");
}

// Step labels are presentation of the original persisted event, not inferred state.
const stepLabels={
  [AutomationStepKind.UNSPECIFIED]:"Неизвестный шаг",
  [AutomationStepKind.CLAIMED]:"Намерение сохранено",
  [AutomationStepKind.WAITING_TIME]:"Ожидание срока",
  [AutomationStepKind.WAIT_RELEASED]:"Ожидание завершено",
  [AutomationStepKind.STARTED]:"Попытка начата",
  [AutomationStepKind.LEASE_EXPIRED]:"Аренда истекла",
  [AutomationStepKind.REJECTED]:"Действие отклонено",
  [AutomationStepKind.RETRYABLE]:"Повторяемая ошибка",
  [AutomationStepKind.UNKNOWN]:"Подтверждение неизвестно",
  [AutomationStepKind.COMMITTED]:"Действие подтверждено",
  [AutomationStepKind.CANCELLED]:"Отмена",
  [AutomationStepKind.SOURCE_STALE]:"Источник изменён",
  [AutomationStepKind.CONDITION_FALSE]:"Условие ложно",
  [AutomationStepKind.CONDITION_UNKNOWN]:"Факт неизвестен",
  [AutomationStepKind.APPROVAL_DELEGATED]:"Согласование передано",
  [AutomationStepKind.APPROVAL_GRANTED]:"Согласовано",
  [AutomationStepKind.APPROVAL_REJECTED]:"Отклонено",
  [AutomationStepKind.APPROVAL_ESCALATED]:"Эскалация согласования",
  [AutomationStepKind.APPROVAL_EXPIRED]:"Срок согласования истёк",
  [AutomationStepKind.RECOVERY_AUTHORIZED]:"Оператор разрешил дополнительную попытку",
} satisfies Record<AutomationStepKind,string>;

// Exhaustive presentation of the server's typed disposition, not a rule engine.
function runDisposition(value:AutomationRunDisposition) {
  switch(value) {
    case AutomationRunDisposition.COMMITTED:
      return {title:"Задача подтверждена",detail:"",retry:false};
    case AutomationRunDisposition.RETRY_READY:
      return {title:"Готово к повтору",detail:"Повторяется только сохранённое намерение.",retry:true};
    case AutomationRunDisposition.CONDITION_FALSE:
      return {title:"Условие не выполнено",detail:"Решение сохранено; задача не создаётся.",retry:false};
    case AutomationRunDisposition.CONDITION_UNKNOWN:
      return {title:"Недостаточно данных",detail:"Неизвестный факт не разрешает выполнение. Решение сохранено.",retry:false};
    case AutomationRunDisposition.AUTHORITY_MISSING:
      return {title:"Полномочие отозвано",detail:"Полномочие автора закреплённой версии или инициатора отложенного запуска больше недействительно. Отмените запуск; для новых источников опубликуйте правило от действующего администратора.",retry:false};
    case AutomationRunDisposition.WAITING_ASSIGNEE:
      return {title:"Ожидает ответственного",detail:"Ответственный неактивен. Восстановите доступ и обновите историю.",retry:false};
    case AutomationRunDisposition.MODULE_PAUSED:
      return {title:"Автоматизация приостановлена",detail:"Исполнение новых действий отключено в настройках организации. Сверка исходных квитанций доступна.",retry:false};
    case AutomationRunDisposition.RULE_SUPERSEDED:
      return {title:"Исполнение прекращено",detail:"Правило было отключено после запуска. Новая задача по этому запуску запрещена.",retry:false};
    case AutomationRunDisposition.RECONCILE_RECEIPT:
      return {title:"Требуется сверка подтверждения",detail:"Найдено возможное подтверждение Task. Rust сверит исходное намерение без новой задачи.",retry:true};
    case AutomationRunDisposition.WAITING_CAPACITY:
      return {title:"Ожидает свободной ёмкости",detail:"Лимит одновременных попыток достигнут. Запуск сохранён, попытка не израсходована. После освобождения места обновите историю.",retry:false};
    case AutomationRunDisposition.WAITING_RATE_LIMIT:
      return {title:"Ожидает лимита частоты",detail:"Лимит частоты достигнут. Запуск сохранён, попытка не израсходована. Обновите историю позже.",retry:false};
    case AutomationRunDisposition.EXECUTING:
      return {title:"Выполняется",detail:"Другой запрос владеет временным правом исполнения.",retry:false};
    case AutomationRunDisposition.WAITING_HUMAN:
      return {title:"Ожидает завершения задач",detail:"После выполнения предыдущих задач процесс продолжится автоматически.",retry:false};
    case AutomationRunDisposition.WAITING_TIME:
      return {title:"Ожидает срока",detail:"Сохранённое намерение продолжится по Cron после указанного срока.",retry:false};
    case AutomationRunDisposition.FAILED:
      return {title:"Действие отклонено",detail:"Исходный владелец отклонил намерение. Автоматический повтор запрещён; проверьте причину.",retry:false};
    case AutomationRunDisposition.WAITING_ACTION_TIME:
      return {title:"Ожидает срока действия",detail:"Действие начнётся не ранее указанного срока от запуска и только после выполнения зависимостей.",retry:false};
    case AutomationRunDisposition.BACKOFF:
      return {title:"Пауза перед повтором",detail:"Обновите историю после наступления срока следующей попытки.",retry:false};
    case AutomationRunDisposition.ATTEMPTS_EXHAUSTED:
      return {title:"Лимит попыток исчерпан",detail:"Новые попытки запрещены; подтверждение уже выполненной задачи может быть восстановлено.",retry:false};
    case AutomationRunDisposition.CANCELLED:
      return {title:"Запуск отменён",detail:"Оставшиеся действия остановлены. Уже созданные задачи и их квитанции сохранены.",retry:false};
    case AutomationRunDisposition.APPROVAL_BLOCKED:
      return {title:"Согласование и ожидание",detail:"Задача ещё не создана. Решение и срок проверяет сервер.",retry:false};
    case AutomationRunDisposition.SOURCE_STALE:
      return {title:"Источник изменился",detail:"Исходная задача была завершена или перенесена до создания результата. Повтор запрещён.",retry:false};
    default:
      return {title:"Состояние неизвестно",detail:"Обновите историю перед продолжением.",retry:false};
  }
}

function approvalModeLabel(value:AutomationApprovalMode) {
  switch(value) {
    case AutomationApprovalMode.SINGLE:return "Один согласующий";
    case AutomationApprovalMode.SERIAL:return "Последовательное согласование";
    case AutomationApprovalMode.PARALLEL:return "Параллельное согласование";
    default:return "Без согласования";
  }
}
function approvalStatusLabel(value:AutomationApprovalGateStatus) {
  switch(value) {
    case AutomationApprovalGateStatus.WAITING_APPROVAL:return "Ожидает решения";
    case AutomationApprovalGateStatus.WAITING_TIME:return "Ожидает срока";
    case AutomationApprovalGateStatus.READY:return "Готово к исполнению";
    case AutomationApprovalGateStatus.REJECTED:return "Отклонено";
    case AutomationApprovalGateStatus.EXPIRED:return "Срок истёк";
    case AutomationApprovalGateStatus.AUTHORITY_MISSING:return "Полномочия согласующего изменены";
    case AutomationApprovalGateStatus.SUPERSEDED:return "Версия правила заменена";
    case AutomationApprovalGateStatus.CANCELLED:return "Отменено";
    case AutomationApprovalGateStatus.COMMITTED:return "Задача подтверждена";
    case AutomationApprovalGateStatus.RECONCILING:return "Проверяется подтверждение задачи";
    case AutomationApprovalGateStatus.SOURCE_STALE:return "Источник изменился";
    default:return "Неизвестное состояние";
  }
}
function decisionLabel(value:AutomationApprovalDecision) {
  switch(value) {
    case AutomationApprovalDecision.APPROVE:return "Одобрено";
    case AutomationApprovalDecision.REJECT:return "Отклонено";
    default:return "Нет решения";
  }
}
function triggerLabel(trigger:AutomationTrigger) {
  switch(trigger) {
    case AutomationTrigger.INTERACTION_CREATED: return "Взаимодействие создано";
    case AutomationTrigger.DEAL_CREATED: return "Сделка создана";
    case AutomationTrigger.DEAL_CHANGED: return "Сделка изменена";
    case AutomationTrigger.CASE_ASSIGNMENT_CHANGED: return "Назначение обращения изменено";
    case AutomationTrigger.HEALTH_THRESHOLD_CROSSED: return "Изменилась категория здоровья клиента";
    case AutomationTrigger.TASK_ASSIGNMENT_CHANGED: return "Владелец задачи изменён";
    case AutomationTrigger.TASK_OVERDUE: return "Задача просрочена";
    case AutomationTrigger.SCHEDULE_DUE: return "Расписание";
    case AutomationTrigger.IMPORT_FINISHED: return "Итог импорта данных";
    default: return "Неизвестный источник";
  }
}
// Only the shared correlated decoder's allowlisted presentation reaches the editor.
function processReadError(error:unknown,locale:string):string {
  const decoded=api.decodeError(error);
  const suffix=decoded.requestId&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(decoded.requestId)
    ?" Запрос: "+decoded.requestId:"";
  if(suffix&&decoded.text.endsWith(suffix)){
    return processText(locale,decoded.text.slice(0,-suffix.length))+" "+processText(locale,"Запрос")+": "+decoded.requestId;
  }
  return processText(locale,decoded.text);
}
function automationErrorLabel(code:string) {
  switch(code) {
    case "ACTIVITIES_AUTOMATION_RELATED_DEAL_STALE":
      return "Связанная сделка изменилась во время запуска. Повторите проверку правила.";
    case "AUTOMATION_SERVICE_START_SCOPE_DENIED":
      return "Сервисный запуск недоступен для этого источника или правила. Требуется штатный администратор.";
    case "ACTIVITIES_AUTOMATION_ACTION_CYCLE":
      return "В графе есть циклическая зависимость.";
    case "ACTIVITIES_AUTOMATION_ACTION_DUPLICATE":
      return "Ключ действия повторяется.";
    case "ACTIVITIES_AUTOMATION_ACTION_DEPENDENCY_INVALID":
      return "Зависимость отсутствует, повторяется или указывает на само действие.";
    case "ACTIVITIES_AUTOMATION_ACTION_LIMIT":
      return "В графе допускается до 16 действий вместе с primary.";
    case "ACTIVITIES_AUTOMATION_ACTION_INVALID":
      return "Проверьте ключ, название, приоритет и срок действия.";
    case "ACTIVITIES_AUTOMATION_BRANCH_DEADLINE_INVALID":
      return "Срок ветви: положительное число до 31536000 и не меньше напоминания.";
    case "AUTOMATION_HYPOTHETICAL_GRAPH_CONFLICT":
      return "Не совмещайте сохранённый и пробный графы.";
    case "AUTOMATION_GRAPH_EXECUTION_NOT_SUPPORTED":
      return "Публикация поддерживает до 16 задач с зависимостями для всех поддерживаемых событий. Для отдельного срока задайте положительный основной срок.";
    case "ACTIVITIES_AUTOMATION_GROUP_SOURCE_INVALID":
      return "Исходная группа недоступна, несовместима или отличается от закреплённой версии.";
    case "ACTIVITIES_AUTOMATION_CONDITION_BUDGET_EXCEEDED":
      return "Слишком много условий: не более 16 ветвей, 16 условий в ветви и 64 условий всего.";
    case "AUTOMATION_WAIT_CALENDAR_NOT_FOUND":
    case "AUTOMATION_WAIT_CALENDAR_INVALID":
    case "AUTOMATION_WAIT_CALENDAR_DEADLINE_INVALID":
      return "Закреплённый рабочий календарь недоступен или срок вне его расчётного горизонта. Проверьте версию календаря; этот запуск не будет выполнен.";
    case "AUTOMATION_HEALTH_SOURCE_MISSING":
      return "Исходные снимки здоровья клиента не подтверждены. Проверьте историю Customer Success.";
    case "AUTOMATION_TASK_ASSIGNMENT_SOURCE_MISSING":
      return "Исходное изменение владельца задачи не подтверждено. Проверьте историю задачи.";
    case "AUTOMATION_CASE_SOURCE_MISSING":
      return "Исходное событие назначения обращения не подтверждено. Проверьте историю обращения.";
    case "AUTOMATION_SCHEDULE_LOCAL_TIME_INVALID":
      return "Местное время или часовой пояс недопустимы. Укажите однозначное время для всех дат серии.";
    case "AUTOMATION_SCHEDULE_CALENDAR_INVALID":
      return "Недопустимый календарный интервал, количество или сочетание параметров расписания.";
    case "AUTOMATION_SCHEDULE_SOURCE_INVALID":
      return "Такт расписания не соответствует закреплённой версии правила или клиенту.";
    case "AUTOMATION_TASK_SOURCE_STALE":
      return "Исходная задача завершена или перенесена до создания результата.";
    case "AUTOMATION_TASK_OWNER_UNAVAILABLE":
      return "Сервис создания задач временно недоступен. Запуск будет повторён.";
    case "ACTIVITIES_ASSIGNEE_NOT_ENROLLED":
      return "Исполнитель больше не активен или не имеет доступа.";
    default:
      return code;
  }
}
function runResource(ruleId:string,sourceType:AutomationTrigger,sourceId:string,ruleVersion:bigint) {
  return ruleId+"/"+sourceType+"/"+sourceId+"/"+ruleVersion.toString();
}
function parseRunResource(resourceId:string) {
  const parts=resourceId.split("/");
  if(parts.length===2&&parts[0]&&parts[1]) {
    // Pending browser mutations created by the original Interaction-only
    // screen remain resolvable through the backward-compatible GetRun path.
    return {ruleId:parts[0],sourceType:AutomationTrigger.INTERACTION_CREATED,
      sourceId:parts[1],expectedRuleVersion:0n};
  }
  const [ruleId,sourceType,sourceId,version]=parts;
  const parsedType=Number(sourceType);
  if(!version)throw Error("Некорректная версия запуска");
  let expectedRuleVersion:bigint;
  try { expectedRuleVersion=BigInt(version); } catch { throw Error("Некорректная версия запуска"); }
  const supportedTypes:number[]=[AutomationTrigger.INTERACTION_CREATED,
    AutomationTrigger.DEAL_CREATED,AutomationTrigger.DEAL_CHANGED,AutomationTrigger.CASE_ASSIGNMENT_CHANGED,AutomationTrigger.HEALTH_THRESHOLD_CROSSED,AutomationTrigger.TASK_ASSIGNMENT_CHANGED,AutomationTrigger.TASK_OVERDUE,AutomationTrigger.SCHEDULE_DUE,AutomationTrigger.IMPORT_FINISHED];
  if(!ruleId||!sourceId||expectedRuleVersion<1n||!supportedTypes.includes(parsedType))
    throw Error("Некорректный исходный запуск");
  return {ruleId,sourceType:parsedType as AutomationTrigger,sourceId,expectedRuleVersion};
}

type ConditionDraft={field:Field;operator:Op;value:string;negate:boolean};
type GroupSource={ruleId:string;version:bigint;groupNumber:number};
type GroupDraft={predicates:ConditionDraft[];source?:GroupSource;taskSubject?:string;taskPriority?:TaskPriority;taskDue?:string};
const groupDraft=(group:NonNullable<AutomationRule["conditions"]>["anyOf"][number]):GroupDraft=>({
  predicates:group.allOf.map(predicate=>({field:predicate.field,operator:predicate.operator,
    value:predicate.textOperand??predicate.integerOperand?.toString()??"",negate:predicate.negate})),
  ...(group.source?{source:{ruleId:group.source.ruleId,version:group.source.version,groupNumber:group.source.groupNumber}}:{}),
  ...(group.taskAction?{taskSubject:group.taskAction.subject,taskPriority:group.taskAction.priority,taskDue:group.taskAction.dueAfterSeconds>0n?group.taskAction.dueAfterSeconds.toString():""}:{})
});
const sourceLabel=(source:GroupSource,locale="ru-RU")=>source.ruleId+" · v"+source.version.toString()+" · "+processText(locale,"группа")+" "+source.groupNumber;
const newPredicate=():ConditionDraft=>({field:Field.ACCOUNT_ID,operator:Op.EQUAL,value:"",negate:false});
const operandless=(operator:Op)=>operator===Op.IS_MISSING||operator===Op.IS_PRESENT||operator===Op.IS_TRUE||operator===Op.IS_FALSE;
const healthScoreField=(field:Field)=>field===Field.PREVIOUS_HEALTH_SCORE||field===Field.CURRENT_HEALTH_SCORE||field===Field.HEALTH_SCORE_DELTA;
const importCountField=(field:Field)=>[Field.IMPORT_SUCCEEDED_ROWS,Field.IMPORT_INVALID_ROWS,Field.IMPORT_TOTAL_ROWS,Field.IMPORT_CHECKPOINT,Field.IMPORT_UNPROCESSED_ROWS,Field.IMPORT_INVALID_RATE_BPS,Field.IMPORT_SUCCESS_RATE_BPS].includes(field);
const integerField=(field:Field)=>field===Field.SOURCE_TASK_DESCRIPTION_LENGTH||field===Field.SOURCE_VERSION||healthScoreField(field)||importCountField(field)||field===Field.SCHEDULE_UTC_WEEKDAY||field===Field.SCHEDULE_UTC_HOUR||field===Field.SCHEDULE_LOCAL_WEEKDAY||field===Field.SCHEDULE_LOCAL_HOUR;
function conditionOperators(field:Field) {
  if(field===Field.SOURCE_TASK_HAS_REMINDER){
    return [{value:Op.IS_TRUE,label:"Истина"},{value:Op.IS_FALSE,label:"Ложь"}];
  }
  return [
    {value:Op.EQUAL,label:"Равно"},
    {value:Op.NOT_EQUAL,label:"Не равно"},
    ...(integerField(field)?[{value:Op.AT_LEAST,label:"Не меньше"},{value:Op.AT_MOST,label:"Не больше"}]:[]),
    ...([Field.DEAL_ID,Field.PREVIOUS_ASSIGNEE_ID,Field.CURRENT_ASSIGNEE_ID,Field.PREVIOUS_TEAM_ID,Field.CURRENT_TEAM_ID,Field.TELEGRAM_DIRECTION,Field.SOURCE_TASK_DESCRIPTION_LENGTH].includes(field)?
      [{value:Op.IS_MISSING,label:"Отсутствует"},{value:Op.IS_PRESENT,label:"Присутствует"}]:[])
  ];
}

const conditionFieldLabels:Partial<Record<Field,string>>={
  [Field.ACCOUNT_ID]:"Клиент",[Field.DEAL_ID]:"ID сделки",[Field.SOURCE_VERSION]:"Версия источника",
  [Field.DEAL_EVENT_ACTION]:"Вид изменения",[Field.PREVIOUS_STAGE_ID]:"Предыдущий этап",[Field.CURRENT_STAGE_ID]:"Новый этап",
  [Field.PREVIOUS_STATUS]:"Предыдущий статус",[Field.CURRENT_STATUS]:"Новый статус",
  [Field.PREVIOUS_HEALTH_BAND]:"Предыдущая категория",[Field.CURRENT_HEALTH_BAND]:"Новая категория",
  [Field.PREVIOUS_HEALTH_SCORE]:"Предыдущий балл",[Field.CURRENT_HEALTH_SCORE]:"Новый балл",[Field.HEALTH_SCORE_DELTA]:"Изменение балла",
  [Field.PREVIOUS_QUEUE_ID]:"Предыдущая очередь",[Field.CURRENT_QUEUE_ID]:"Новая очередь",
  [Field.PREVIOUS_OWNER_KIND]:"Предыдущий тип владельца",[Field.CURRENT_OWNER_KIND]:"Новый тип владельца",
  [Field.PREVIOUS_ASSIGNEE_ID]:"Предыдущий сотрудник",[Field.CURRENT_ASSIGNEE_ID]:"Новый сотрудник",
  [Field.PREVIOUS_TEAM_ID]:"Предыдущая команда",[Field.CURRENT_TEAM_ID]:"Новая команда",
  [Field.IMPORT_OUTCOME]:"Итог импорта",[Field.IMPORT_SUCCEEDED_ROWS]:"Успешные строки",
  [Field.IMPORT_INVALID_ROWS]:"Отклонённые строки",[Field.IMPORT_TOTAL_ROWS]:"Всего строк",
  [Field.IMPORT_CHECKPOINT]:"Обработано строк",
  [Field.IMPORT_UNPROCESSED_ROWS]:"Не обработано строк",
  [Field.IMPORT_INVALID_RATE_BPS]:"Доля отклонённых строк (10000 = 100%)",
  [Field.IMPORT_SUCCESS_RATE_BPS]:"Доля успешных строк (10000 = 100%)",
  [Field.SCHEDULE_UTC_WEEKDAY]:"День недели такта UTC (1 — пн, 7 — вс)",
  [Field.SCHEDULE_UTC_HOUR]:"Час такта UTC (0–23)",
  [Field.SCHEDULE_LOCAL_WEEKDAY]:"Местный день недели такта (1 — пн, 7 — вс)",
  [Field.SCHEDULE_LOCAL_HOUR]:"Местный час такта (0–23)",
  [Field.SOURCE_TASK_PRIORITY]:"Приоритет исходной задачи",
  [Field.SOURCE_TASK_DESCRIPTION_LENGTH]:"Длина описания исходной задачи (символы)",
  [Field.SOURCE_TASK_HAS_REMINDER]:"Напоминание исходной задачи настроено",
  [Field.INTERACTION_KIND]:"Тип взаимодействия",[Field.TELEGRAM_DIRECTION]:"Направление Telegram",
  [Field.RELATED_DEAL_STATUS]:"Текущий статус связанной сделки",
};
function conditionDescription(field:Field,operator:Op,value:string,negate:boolean,locale="ru-RU"){
  const tr=(source:string)=>processText(locale,source);
  const fieldLabel=conditionFieldLabels[field];
  const fact=fieldLabel?tr(fieldLabel):tr("Неизвестный факт")+" "+String(field);
  const label=conditionOperators(field).find(op=>op.value===operator)?.label;
  const comparison=label?tr(label):tr("Неизвестное сравнение")+" "+String(operator);
  return (negate?tr("НЕ")+" ":"")+fact+" · "+comparison+(operandless(operator)?"":" · "+(value||tr("Значение не задано")));
}

// Read the exact published group via the original typed owner. No form
// submission or external effect occurs until the caller is explicitly saved.
function ImportConditionGroup({ruleId,trigger,pending,onImport,locale}:{ruleId:string;trigger:AutomationTrigger;pending:boolean;locale:string;onImport:(group:GroupDraft)=>void}){
  const tr=(source:string,parameters?:Record<string,string>)=>processText(locale,source,parameters);
  const [id,setId]=useState(""),[version,setVersion]=useState("1");
  const [lookup,setLookup]=useState<{ruleId:string;version:bigint}>();
  const valid=id.trim()!==""&&id.trim()!==ruleId&&/^[1-9][0-9]{0,15}$/.test(version)&&BigInt(version)<=9_007_199_254_740_991n;
  const query=useQuery(useCallback(async(signal:AbortSignal)=>{
    if(!lookup)return undefined;
    return (await api.automations.getAutomationRule(lookup,{signal})).rule;
  },[lookup]));
  const source=query.data?.ruleId===lookup?.ruleId&&query.data?.version===lookup?.version?query.data:undefined;
  return <details>
    <summary>{tr("Повторно использовать опубликованную группу")}</summary>
    <TextField label={tr("ID исходного правила")} value={id} onChange={event=>{setId(event.target.value);setLookup(undefined);}}/>
    <TextField label={tr("Версия исходного правила")} type="number" value={version} onChange={event=>{setVersion(event.target.value);setLookup(undefined);}}/>
    <Button type="button" variant="secondary" disabled={!valid||pending||query.busy}
      onClick={()=>setLookup({ruleId:id.trim(),version:BigInt(version)})}>{tr("Загрузить группы")}</Button>
    <QueryNotice query={query}/>
    {source&&source.trigger!==trigger&&<p role="alert">{tr("Событие запуска не совпадает.")}</p>}
    {source&&source.trigger===trigger&&<>
      {source.conditions?.anyOf.length?source.conditions.anyOf.map((group,index)=><div key={index}>
        <p>{tr("Группа")} {index+1}: {group.allOf.map(p=>conditionDescription(p.field,p.operator,p.textOperand??p.integerOperand?.toString()??"",p.negate,locale)).join(" "+tr("И")+" ")}</p>
        <Button type="button" variant="secondary" disabled={pending||!!group.source}
          onClick={()=>onImport({...groupDraft(group),source:{ruleId:source.ruleId,version:source.version,groupNumber:index+1}})}>{tr("Использовать группу {number}",{number:String(index+1)})}</Button>
      </div>):<p>{tr("В этой версии нет групп.")}</p>}
      <p>{tr("Условия закрепляются по опубликованной версии. Действие ветви можно настроить отдельно. Вложенные ссылки не поддерживаются.")}</p>
    </>}
  </details>;
}

type ActionSource={ruleId:string;version:bigint};
function ImportActionTemplate({ruleId,pending,onImport,locale}:{ruleId:string;pending:boolean;locale:string;onImport:(rule:AutomationRule)=>void}){
  const tr=(value:string)=>processText(locale,value);
  const [id,setId]=useState(""),[version,setVersion]=useState("1");
  const [lookup,setLookup]=useState<ActionSource>();
  const valid=id.trim()!==""&&id.trim()!==ruleId&&/^[1-9][0-9]{0,15}$/.test(version)&&BigInt(version)<=9_007_199_254_740_991n;
  const query=useQuery(useCallback(async(signal:AbortSignal)=>{
    if(!lookup)return undefined;
    return (await api.automations.getAutomationRule(lookup,{signal})).rule;
  },[lookup]));
  const source=query.data?.ruleId===lookup?.ruleId&&query.data?.version===lookup?.version?query.data:undefined;
  return <details>
    <summary>{tr("Повторно использовать действие")}</summary>
    <TextField label={tr("ID правила-шаблона")} value={id} onChange={event=>{setId(event.target.value);setLookup(undefined);}}/>
    <TextField label={tr("Версия правила-шаблона")} type="number" value={version} onChange={event=>{setVersion(event.target.value);setLookup(undefined);}}/>
    <Button type="button" variant="secondary" disabled={!valid||pending||query.busy}
      onClick={()=>setLookup({ruleId:id.trim(),version:BigInt(version)})}>{tr("Загрузить действие")}</Button>
    <QueryNotice query={query}/>
    {source&&<>
      <p>{source.ruleId} · v{source.version.toString()} · {source.taskSubject} · {source.ownerTeamId||source.assigneeEmail} · {tr(actionPriorityLabel(source.taskPriority))} · {source.dueAfterSeconds.toString()} / {source.reminderAfterSeconds.toString()}</p>
      <p>{tr("Действия шаблона")}: {(source.omitPrimaryTask?0:1)+source.draftActions.length}</p>
      <p>{tr("Число попыток (0 — стандартные 5)")}: {source.retryAttemptLimit.toString()} · {tr("Начальная задержка повтора (секунды, 0 — стандартные 5)")}: {source.retryDelaySeconds.toString()}</p>
      {source.draftActions.map(node=><p key={node.key}>{node.key} · {node.subject} · {node.dependsOn.join(", ")}</p>)}
      {source.actionSourceRuleId?<p>{tr("Вложенные шаблоны не поддерживаются.")}</p>:
        <Button type="button" variant="secondary" disabled={pending||query.busy} onClick={()=>onImport(source)}>{tr("Использовать действие")}</Button>}
    </>}
  </details>;
}
function scheduleDescription(rule:AutomationRule,locale="ru-RU") {
  const tr=(source:string)=>processText(locale,source);
  const frequency=rule.scheduleCalendarFrequency;
  const repeat=frequency!==AutomationCalendarFrequency.UNSPECIFIED?
    tr("Календарь")+" "+(rule.scheduleTimezone||"UTC")+": "+tr(({1:"дни",2:"недели",3:"месяцы"}[frequency as 1|2|3]??"неизвестно"))+
      " · "+tr("Интервал")+" "+rule.scheduleCalendarInterval.toString()+" · "+tr("Количество")+" "+rule.scheduleCalendarCount.toString():
    rule.scheduleIntervalSeconds===0n?tr("Однократно"):tr("Интервал")+" "+rule.scheduleIntervalSeconds.toString()+" "+tr("сек.");
  return tr("Клиент")+": "+rule.scheduleAccountId+" · "+tr("Первый срок UTC")+": "+new Date(Number(rule.scheduleStartMillis)).toISOString()+" · "+repeat+
    (rule.scheduleTimezone?" · "+tr("Местный старт")+": "+rule.scheduleLocalStart:"");
}

// Explicit read-only inspection; mount the query only on operator request.
function PublishedRuleDetails({ruleId,version,locale}:{ruleId:string;version:bigint;locale:string}) {
  const tr=(source:string,parameters?:Record<string,string>)=>processText(locale,source,parameters);
  const definition=useQuery(useCallback(async(signal:AbortSignal)=>
    (await api.automations.getAutomationRule({ruleId,version},{signal})).rule,[ruleId,version]));
  const rule=definition.data;
  return <section lang={locale} aria-label={tr("Закреплённая версия правила")}>
    <QueryNotice query={definition}/>
    {rule&&<>
      <h3>{tr("Опубликованная версия {n}",{n:rule.version.toString()})}</h3>
      <p>{tr("Название задачи")}: {rule.taskSubject}</p>
      {rule.processMetadata&&<p>{tr("Поля процесса")}: {metadataDescription(rule)}</p>}
      {rule.actionSourceRuleId&&<p>{tr("Шаблон действия")}: {rule.actionSourceRuleId} · v{rule.actionSourceVersion.toString()}</p>}
      <p>{tr("Событие")}: {tr(triggerLabel(rule.trigger))} · {tr("Ответственный")}: {rule.ownerTeamId?tr("Команда")+": "+rule.ownerTeamId:rule.assigneeEmail} · {tr(rule.retired?"Выведено из эксплуатации":rule.enabled?"Активно при публикации":"Отключено при публикации")}</p>
      <p>{tr("Срок задачи после начала создания")}: {rule.dueAfterSeconds.toString()} {tr("сек.")} · {tr("Ожидание")}: {rule.waitAfterSeconds.toString()} {tr("сек.")}</p>
      {rule.trigger===AutomationTrigger.IMPORT_FINISHED&&<p>{tr("Клиент для задачи по импорту")}: {rule.importAccountId}</p>}
      {rule.trigger===AutomationTrigger.SCHEDULE_DUE&&<p>{scheduleDescription(rule,locale)}</p>}
      {rule.waitCalendarId&&<p>{tr("Календарь")}: {rule.waitCalendarId} · v{rule.waitCalendarVersion.toString()}</p>}
      <p>{tr("Повторы")}: {rule.retryAttemptLimit===0n?"5":rule.retryAttemptLimit.toString()} · {tr("Базовая задержка")}: {" "}{rule.retryDelaySeconds===0n?"5":rule.retryDelaySeconds.toString()} {tr("сек.")}</p>
      {rule.conditions?<ol>{rule.conditions.anyOf.map((group,index)=><li key={index}>
        {tr("Группа ИЛИ")} {index+1}{group.source&&<p>{tr("Источник")}: {sourceLabel(group.source,locale)}</p>}
        {group.taskAction&&<p>{tr("Действие ветви")}: {group.taskAction.subject||tr("Как в правиле")} · {group.taskAction.priority?tr(actionPriorityLabel(group.taskAction.priority)):tr("Как в правиле")} · {group.taskAction.dueAfterSeconds>0n?group.taskAction.dueAfterSeconds.toString()+" "+tr("сек."):tr("Как в правиле")}</p>}<ul>{group.allOf.map((predicate,position)=><li key={position}>
          {conditionDescription(predicate.field,predicate.operator,predicate.textOperand??predicate.integerOperand?.toString()??"",predicate.negate,locale)}
        </li>)}</ul>
      </li>)}</ol>:<p>{tr("Без дополнительных условий")}</p>}
      {rule.approvalPolicy&&<p>{tr(approvalModeLabel(rule.approvalPolicy.mode))} ·
        {" "}{rule.approvalPolicy.firstApprover}{rule.approvalPolicy.secondApprover&&" / "+rule.approvalPolicy.secondApprover}
        {" · "}{tr(rule.approvalPolicy.joinAny?"Достаточно одного одобрения":"Все требуемые решения")}
        {" · "}{tr("Ожидание")} {rule.approvalPolicy.delaySeconds.toString()} {tr("сек.")}; {tr("истечение")} {rule.approvalPolicy.expirySeconds.toString()} {tr("сек.")}</p>}
      {rule.approvalPolicy&&rule.approvalPolicy.escalationSlot>0n&&<p>{tr("Эскалация шага {step} через {seconds} сек.",{step:rule.approvalPolicy.escalationSlot.toString(),seconds:rule.approvalPolicy.escalationAfterSeconds.toString()})} → {rule.approvalPolicy.escalationApprover}</p>}
    </>}
  </section>;
}
// Compare immutable revisions via the owner, and use the normal validated
// publication form for cloning and restoring. Restoration never rewrites history.
function actionPriorityLabel(priority:TaskPriority) {
  switch(priority){
    case TaskPriority.LOW:return "Низкий приоритет";
    case TaskPriority.NORMAL:return "Обычный приоритет";
    case TaskPriority.URGENT:return "Срочный приоритет";
    default:return "Высокий приоритет";
  }
}
function metadataDescription(rule:AutomationRule):string{
  const metadata=rule.processMetadata;
  if(!metadata)return "—";
  return [metadata.textLabel?metadata.textLabel+": "+metadata.textValue:"",
    metadata.numberLabel?metadata.numberLabel+": "+(metadata.numberValue?.toString()??"—"):"",
    "v"+metadata.workspaceVersion.toString()].filter(Boolean).join(" · ");
}
function revisionFields(rule:AutomationRule,locale:string):[string,string][] {
  const tr=(source:string)=>processText(locale,source);
  const inherit=tr("Как в правиле");
  const conditions=rule.conditions?.anyOf.map(group=>
    (group.source?"["+sourceLabel(group.source,locale)+"] ":"")+group.allOf.map(predicate=>
    conditionDescription(predicate.field,predicate.operator,predicate.textOperand??predicate.integerOperand?.toString()??"",predicate.negate,locale)).join(" "+tr("И")+" ")+(group.taskAction?" → "+(group.taskAction.subject||inherit)+" / "+(group.taskAction.priority?tr(actionPriorityLabel(group.taskAction.priority)):inherit)+" / "+(group.taskAction.dueAfterSeconds>0n?group.taskAction.dueAfterSeconds.toString():inherit):"")).join(" "+tr("ИЛИ")+" ")??tr("Без условий");
  const approval=rule.approvalPolicy;
  return [
    ["Событие",tr(triggerLabel(rule.trigger))],
    ["Название задачи",rule.taskSubject],
    ["Поля процесса",metadataDescription(rule)],
    ["Шаблон действия",rule.actionSourceRuleId?rule.actionSourceRuleId+" v"+rule.actionSourceVersion.toString():"—"],
    ["Приоритет создаваемой задачи",tr(actionPriorityLabel(rule.taskPriority))],
    ["Ответственный",rule.ownerTeamId?tr("Команда")+": "+rule.ownerTeamId:rule.assigneeEmail],
    ["Активность",tr(rule.retired?"Выведено из эксплуатации":rule.enabled?"Активно":"Отключено")],
    ["Создавать основную задачу",tr(rule.omitPrimaryTask?"Процесс без создания основной задачи":"Создавать основную задачу")],
    ["Срок задачи",rule.dueAfterSeconds.toString()],
    ["Напоминание",rule.reminderAfterSeconds.toString()],
    ["Ожидание",rule.waitAfterSeconds.toString()],
    ["Порог просрочки (секунды после срока)",rule.overdueGraceSeconds.toString()],
    ["Календарь ожидания",rule.waitCalendarId?rule.waitCalendarId+" v"+rule.waitCalendarVersion.toString():"UTC"],
    ["Повторы",rule.retryAttemptLimit.toString()+" / "+rule.retryDelaySeconds.toString()],
    ["Расписание",rule.trigger===AutomationTrigger.SCHEDULE_DUE?scheduleDescription(rule,locale):"—"],
    ["Клиент импорта",rule.importAccountId||"—"],
    ["Условия",conditions],
    ["Граф черновика",rule.draftActions.map(node=>
      node.key+" ["+node.dependsOn.join(", ")+"] "+(tr(taskOperationLabel(node.kind))+" · ")+JSON.stringify(node.subject)+" · "+
      (node.kind!==AutomationActionKind.CREATE_TASK&&node.kind!==AutomationActionKind.UNSPECIFIED?tr("Целевая задача действия")+": "+(node.existingTask?node.existingTask.taskId+" v"+node.existingTask.version.toString():node.targetActionKey==="source-task"?tr("Исходная задача процесса"):node.targetActionKey||tr("Основная задача"))+" · ":"")+
      (node.descriptionPatch!==undefined?tr("Изменить описание")+": "+JSON.stringify(node.descriptionPatch)+" · ":"")+
      (node.clearDue?tr("Очистить срок")+" · ":"")+
      (node.priority?tr(actionPriorityLabel(node.priority)):inherit)+" · "+
      (node.dueAfterSeconds>0n?node.dueAfterSeconds.toString()+" "+tr("сек."):inherit)+" · "+
      (node.waitForCompletion?tr(node.completionJoinAny?"Достаточно завершения любой предыдущей задачи":"Ждать завершения предыдущих задач")+" · ":"")+
      (node.startAfterSeconds>0n?tr("Начало действия (секунды от запуска)")+": "+node.startAfterSeconds.toString()+" · ":"")+
      tr("Ответственный действия")+": "+(node.ownerTeamId?tr("Команда")+": "+node.ownerTeamId:node.assigneeEmail||inherit)+" · "+
      tr("Напоминание")+": "+(node.reminderAfterSeconds===undefined?inherit:node.reminderAfterSeconds.toString()+" "+tr("сек."))+" · "+
      (node.retryDelaySeconds>0n?node.retryDelaySeconds.toString()+" "+tr("сек."):inherit)+" · "+
      (node.retryAttemptLimit>0n?node.retryAttemptLimit.toString():inherit)+
      (node.approvalPolicy?" · "+[tr(approvalModeLabel(node.approvalPolicy.mode)),node.approvalPolicy.firstApprover,node.approvalPolicy.secondApprover,
        node.approvalPolicy.delaySeconds.toString(),node.approvalPolicy.expirySeconds.toString(),tr(node.approvalPolicy.joinAny?"Достаточно одного одобрения":"Все требуемые решения"),
        node.approvalPolicy.escalationSlot.toString(),node.approvalPolicy.escalationApprover,node.approvalPolicy.escalationAfterSeconds.toString()].join(" / "):"")).join("; ")||"—"],
    ["Согласование",approval?[tr(approvalModeLabel(approval.mode)),approval.firstApprover,approval.secondApprover,
      tr(approval.joinAny?"Достаточно одного одобрения":"Все требуемые решения"),approval.delaySeconds.toString(),approval.expirySeconds.toString(),
      approval.escalationSlot.toString(),approval.escalationApprover,approval.escalationAfterSeconds.toString()].join(" · "):tr("Без согласования")]
  ];
}
function RevisionDifferences({previous,current,locale,matchLabel}:{previous:AutomationRule;current:AutomationRule;locale:string;matchLabel:string}) {
  const tr=(source:string)=>processText(locale,source);
  const before=new Map(revisionFields(previous,locale));
  const changes=revisionFields(current,locale).filter(([name,value])=>before.get(name)!==value);
  const comparable=!!previous.definitionDigest&&!!current.definitionDigest;
  if(comparable&&previous.definitionDigest===current.definitionDigest)return <p>{tr(matchLabel)}</p>;
  return <>
    <p>{tr(comparable?"Определения различаются. Сравнение полей показывает только отображаемые изменения.":"Точное совпадение не подтверждено: контрольная сумма недоступна.")}</p>
    <dl>{changes.map(([name,value])=><div key={name}><dt>{tr(name)}</dt><dd>{before.get(name)} → {value}</dd></div>)}
      <div><dt>{tr("Контрольная сумма определения")}</dt><dd style={{overflowWrap:"anywhere"}}><code>{previous.definitionDigest||"—"}</code> → <code>{current.definitionDigest||"—"}</code></dd></div>
    </dl>
  </>;
}
function RuleRevisionComparison({current,canWrite,pending,onRestore,onClone,locale}:{current:AutomationRule;locale:string;
  canWrite:boolean;pending:boolean;onRestore:(revision:AutomationRule)=>void;onClone:(revision:AutomationRule)=>void}) {
  const tr=(source:string,parameters?:Record<string,string>)=>processText(locale,source,parameters);
  const [open,setOpen]=useState(false);
  return <section aria-label={tr("Версии правила")}>
    <button type="button" className="crm-button crm-button-secondary" aria-expanded={open}
      onClick={()=>setOpen(value=>!value)}>{tr(open?"Скрыть сравнение":"Сравнить версии")}</button>
    {open&&<RuleRevisionPicker locale={locale} current={current} canWrite={canWrite} pending={pending}
      onRestore={onRestore} onClone={onClone}/>}
  </section>;
}
function RuleRevisionPicker({current,canWrite,pending,onRestore,onClone,locale}:{current:AutomationRule;locale:string;
  canWrite:boolean;pending:boolean;onRestore:(revision:AutomationRule)=>void;onClone:(revision:AutomationRule)=>void}) {
  const tr=(source:string,parameters?:Record<string,string>)=>processText(locale,source,parameters);
  const [version,setVersion]=useState(current.version>1n?(current.version-1n).toString():current.version.toString());
  const valid=/^[1-9][0-9]{0,18}$/.test(version)&&BigInt(version)<=current.version;
  const query=useQuery(useCallback(async(signal:AbortSignal)=>{
    if(!valid)return undefined;
    return (await api.automations.getAutomationRule({ruleId:current.ruleId,version:BigInt(version)},{signal})).rule;
  },[current.ruleId,version,valid]));
  const historical=query.data;
  const comparable=valid&&historical?.version===BigInt(version)&&historical.ruleId===current.ruleId?historical:undefined;
  return <>
    <TextField label={tr("Номер версии для сравнения")} type="number" value={version}
      onChange={event=>setVersion(event.target.value)}/>
    {!valid&&<p role="alert">{tr("Укажите опубликованную версию от 1 до {n}.",{n:current.version.toString()})}</p>}
    <QueryNotice query={query}/>
    {comparable&&<>
      <p>{tr("Версия {old} → текущая {next}",{old:comparable.version.toString(),next:current.version.toString()})}</p>
      <RevisionDifferences previous={comparable} current={current} locale={locale} matchLabel="Настройки совпадают."/>
      {canWrite&&<>
        <Button variant="secondary" disabled={pending||query.busy}
          onClick={()=>onClone(comparable)}>{tr("Клонировать версию")}</Button>{" "}
        {!current.retired&&comparable.version!==current.version&&<Button variant="secondary" disabled={pending||query.busy}
          onClick={()=>onRestore(comparable)}>{tr("Восстановить в редакторе")}</Button>}
        <RuleProfileDownload rule={comparable} locale={locale} pending={pending}/>
        <p>{tr("Клон отключён до явной активации. Восстановление создаёт новую версию после проверки и публикации.")}</p>
      </>}
    </>}
  </>;
}

type SavedDraft=NonNullable<Awaited<ReturnType<typeof api.automations.getAutomationDraft>>["draft"]>;
function DraftHistory({latest,pending,onRestore,locale}:{latest:SavedDraft;locale:string;pending:boolean;onRestore:(rule:AutomationRule)=>void}){
  const tr=(source:string,parameters?:Record<string,string>)=>processText(locale,source,parameters);
  const [open,setOpen]=useState(false);
  return <section aria-label={tr("История черновика")}>
    <Button variant="secondary" onClick={()=>setOpen(!open)}>{tr(open?"Скрыть историю черновика":"История черновика")}</Button>
    {open&&<DraftHistoryPicker locale={locale} latest={latest} pending={pending} onRestore={onRestore}/>}
  </section>;
}
function DraftHistoryPicker({latest,pending,onRestore,locale}:{latest:SavedDraft;locale:string;pending:boolean;onRestore:(rule:AutomationRule)=>void}){
  const tr=(source:string,parameters?:Record<string,string>)=>processText(locale,source,parameters);
  const [version,setVersion]=useState((latest.draftVersion>1n?latest.draftVersion-1n:latest.draftVersion).toString());
  const ruleId=latest.candidate?.ruleId??"";
  const valid=/^[1-9][0-9]{0,15}$/.test(version)&&BigInt(version)<=latest.draftVersion;
  const query=useQuery(useCallback(async(signal:AbortSignal)=>{
    if(!valid||!ruleId)return undefined;
    return (await api.automations.getAutomationDraft({ruleId,draftVersion:BigInt(version)},{signal})).draft;
  },[ruleId,version,valid]));
  const historical=valid&&query.data?.draftVersion===BigInt(version)&&query.data.candidate?.ruleId===ruleId?query.data:undefined;
  const candidate=historical?.candidate;
  return <>
    <TextField label={tr("Номер сохранённого черновика")} type="number" value={version} onChange={event=>setVersion(event.target.value)}/>
    {!valid&&<p role="alert">{tr("Укажите версию черновика от 1 до {n}.",{n:latest.draftVersion.toString()})}</p>}
    <QueryNotice query={query}/>
    {historical&&candidate&&<>
      <p>{tr("Черновик {old} → последний {next}",{old:historical.draftVersion.toString(),next:latest.draftVersion.toString()})} · {historical.savedBy}</p>
      <p>{tr("Основа выбранного черновика: {old} · действующая публикация: {next}",{old:historical.baseVersion.toString(),next:latest.currentPublishedVersion.toString()})}</p>
      {latest.candidate&&<RevisionDifferences previous={candidate} current={latest.candidate} locale={locale} matchLabel="Настройки черновиков совпадают."/>}
      {!latest.currentRetired&&historical.draftVersion!==latest.draftVersion&&<Button variant="secondary" disabled={pending||query.busy}
        onClick={()=>onRestore(candidate)}>{tr("Восстановить черновик в редакторе")}</Button>}
      <p>{tr(latest.currentRetired?"Правило нельзя снова активировать. История сохраняется; для новой работы создайте клон.":"Просмотр не меняет историю. Восстановление подготавливает значения на текущей основе; сохранение создаёт новую ревизию с проверкой последней версии черновика.")}</p>
    </>}
  </>;
}

function PinnedRuleInspector({ruleId,version,locale}:{ruleId:string;version:bigint;locale:string}) {
  const [open,setOpen]=useState(false);
  return <>
    <Button variant="secondary" aria-expanded={open} onClick={()=>setOpen(!open)}>{processText(locale,open?"Скрыть версию правила":"Показать версию правила")}</Button>
    {open&&<PublishedRuleDetails ruleId={ruleId} version={version} locale={locale}/>}
  </>;
}

// The screen is ONLY a generated Connect/Rust projection. No browser rule
// interpreter, callback that mutates Tasks, tenant field, or stored second state.
type FlowStep="source"|"conditions"|"wait"|"approval"|"task"|"retry";
const isDocumentChange=(kind:AutomationActionKind)=>kind===AutomationActionKind.ISSUE_DOCUMENT||kind===AutomationActionKind.CANCEL_DOCUMENT_DRAFT||kind===AutomationActionKind.VOID_DOCUMENT;
const taskOperationLabel=(kind:AutomationActionKind)=>kind===AutomationActionKind.CREATE_TASK||kind===AutomationActionKind.UNSPECIFIED?"Создать задачу":kind===AutomationActionKind.UPDATE_TASK?"Изменить задачу":kind===AutomationActionKind.SCHEDULE_REMINDER?"Запланировать напоминание":kind===AutomationActionKind.COMPLETE_TASK?"Завершить задачу":kind===AutomationActionKind.ADVANCE_STAGE?"Изменить этап сделки":kind===AutomationActionKind.ENROLL_CADENCE?"Включить в Cadence":kind===AutomationActionKind.CHANGE_CADENCE?"Изменить участие в Cadence":kind===AutomationActionKind.CREATE_DOCUMENT?"Создать черновик документа":kind===AutomationActionKind.QUEUE_PURPOSE_CONTACT?"Подготовить согласованный контакт":kind===AutomationActionKind.ISSUE_DOCUMENT?"Выпустить документ":kind===AutomationActionKind.CANCEL_DOCUMENT_DRAFT?"Отменить черновик документа":kind===AutomationActionKind.VOID_DOCUMENT?"Аннулировать документ":kind===AutomationActionKind.ESCALATE_SLA?"Эскалировать SLA":kind===AutomationActionKind.APPLY_PROJECT_TEMPLATE?"Применить шаблон проекта":kind===AutomationActionKind.APPROVE_QUOTE?"Согласовать коммерческое предложение":kind===AutomationActionKind.CREATE_ORDER?"Создать заказ":"Неизвестный тип действия";
function actionResourceLink(action:AutomationRun["actionEvidence"][number],tr:(value:string)=>string){
  if(action.phase!==AutomationActionPhase.CONFIRMED||!action.resourceId)return null;
  switch(action.kind){
    case AutomationActionKind.CREATE_TASK:
    case AutomationActionKind.UPDATE_TASK:
    case AutomationActionKind.SCHEDULE_REMINDER:
    case AutomationActionKind.COMPLETE_TASK:
      return <a href={taskHref(action.resourceId,"")}>{tr("Открыть задачу действия")}</a>;
    case AutomationActionKind.SEND_WEB_CHAT:
      return <span>{tr("Отправка Web Chat через адаптер")}: {action.resourceId}</span>;
    case AutomationActionKind.PUBLISH_OUTBOUND:
      return <span>{tr("Публикация интеграционного события")}: {action.resourceId}</span>;
    case AutomationActionKind.QUEUE_PURPOSE_CONTACT:
      return <span>{tr("Подготовка контакта")}: {action.resourceId}</span>;
    case AutomationActionKind.CREATE_DOCUMENT:
    case AutomationActionKind.ISSUE_DOCUMENT:
    case AutomationActionKind.CANCEL_DOCUMENT_DRAFT:
    case AutomationActionKind.VOID_DOCUMENT:
      return <a href={documentRevisionHref({documentId:action.resourceId,version:action.expectedResourceVersion+1n})}>{tr("Открыть версию документа")}</a>;
    case AutomationActionKind.CREATE_ORDER:
      return action.createOrder?<a href={ordersHref(action.createOrder.accountId,action.resourceId)}>{tr("Открыть заказ действия")}</a>:null;
    case AutomationActionKind.ADVANCE_STAGE:
      return <a href={dealHref(action.resourceId)}>{tr("Открыть сделку")}</a>;
    case AutomationActionKind.ESCALATE_SLA:
      return <a href={serviceHref({caseId:action.resourceId})}>{tr("Открыть обращение")}</a>;
    case AutomationActionKind.APPLY_PROJECT_TEMPLATE:
      return <a href={projectHref({projectId:action.resourceId})}>{tr("Открыть проект")}</a>;
    default:
      // A quote without its deal and a cadence enrollment have no direct route.
      return null;
  }
}
type FlowAction={kind:AutomationActionKind;key:string;dependencies:string;subject:string;reminder:string;owner:string;waitForCompletion:boolean;completionJoinAny:boolean;startAfter:string};
const dependencyKeys=(value:string)=>value.split(",").map(key=>key.trim()).filter(Boolean);
// Protobuf int64 representation only; never encode a domain range here.
const wireInteger=(value:string)=>{
  if(!/^-?\d+$/.test(value.trim()))return false;
  const integer=BigInt(value);
  return integer>=-9_223_372_036_854_775_808n&&integer<=9_223_372_036_854_775_807n;
};
type FlowDraft={trigger:AutomationTrigger;groups:GroupDraft[];wait:string;approval:AutomationApprovalMode;
  joinAny:boolean;firstApprover:string;secondApprover:string;subject:string;assigneeLabel:string;priority:TaskPriority;reminder:string;attempts:string;enabled:boolean;omitPrimaryTask:boolean;actions:readonly FlowAction[]};
function RuleFlow({draft,onFocus,onAdd,onMove,onCopy,onRemove,onAddAction,onFocusAction,onConnect,onDisconnect,pending,lockedActions,locale}:{draft:FlowDraft;locale:string;onFocus:(step:FlowStep)=>void;
  onAdd:(step:"conditions"|"wait"|"approval")=>void;onMove:(from:number,to:number)=>void;
  onCopy:(index:number)=>void;onRemove:(index:number)=>void;onAddAction:()=>void;onFocusAction:(index:number)=>void;
  onConnect:(key:string,index:number)=>void;onDisconnect:(key:string,index:number)=>void;pending:boolean;lockedActions:boolean}) {
  const tr=(source:string,parameters?:Record<string,string>)=>processText(locale,source,parameters);
  const dragged=useRef<number|undefined>(undefined);
  const draggedAction=useRef<string|undefined>(undefined);
  // Only present uniquely identifiable predecessors. The original owner still
  // validates all keys, missing references and cycles on the submitted draft.
  const keys=draft.actions.map(node=>node.key.trim());
  const predecessors=[...(draft.omitPrimaryTask?[]:["primary"]),...keys.filter(key=>key!==""&&key!=="primary"&&keys.filter(other=>other===key).length===1)];
  const move=(from:number,to:number)=>{if(!pending&&from!==to&&from>=0&&to>=0&&from<draft.groups.length&&to<draft.groups.length)onMove(from,to);};
  const tile={border:"1px solid currentColor",borderRadius:8,padding:12,minWidth:0,overflowWrap:"anywhere" as const};
  const arrow=<div aria-hidden="true" style={{textAlign:"center",fontSize:"1.25rem"}}>↓</div>;
  const lanes={display:"grid",gridTemplateColumns:"repeat(auto-fit,minmax(min(100%, 12rem),1fr))",gap:8};
  const gated=draft.approval!==AutomationApprovalMode.UNSPECIFIED;
  return <section lang={locale} aria-label={tr("Схема процесса")} style={{minWidth:0,marginBlock:12}}>
    <h4>{tr("Схема процесса")}</h4>
    <p>{draft.enabled?tr("Будет активным после публикации"):tr("Будет отключён после публикации")} ·
      {tr("Нажмите узел, чтобы изменить его параметры. Схема отражает штатный исполняемый процесс, не отдельную программу.")}</p>
    <div role="group" aria-label={tr("Палитра узлов")} style={{display:"flex",gap:8,flexWrap:"wrap"}}>
      <Button type="button" variant="secondary" onClick={()=>onAdd("conditions")}>{tr("Добавить ветвь условий")}</Button>
      <Button type="button" variant="secondary" onClick={()=>onAdd("wait")}>{tr("Добавить ожидание")}</Button>
      <Button type="button" variant="secondary" onClick={()=>onAdd("approval")}>{tr("Добавить согласование")}</Button>
      <Button type="button" variant="secondary" disabled={pending||lockedActions||draft.actions.length>=15} onClick={onAddAction}>{tr("Добавить задачу в схему")}</Button>
    </div>
    <div style={{...tile,textAlign:"center"}}>
      <Button type="button" variant="secondary" onClick={()=>onFocus("source")}>{tr("Узел события")}</Button>
      <p>{tr(triggerLabel(draft.trigger))}</p>
    </div>
    {arrow}
    <div style={tile}>
      <Button type="button" variant="secondary" onClick={()=>onFocus("conditions")}>{tr("Узел решения")}</Button>
      {draft.groups.length===0?<p>{tr("Без дополнительных условий")}</p>:<div style={lanes}>
        {draft.groups.map((group,i)=><div key={i} style={tile}
          role="group" aria-label={tr("Ветвь ИЛИ")+" "+(i+1)}
          draggable={!pending&&draft.groups.length>1}
          onDragStart={event=>{if(pending)return;dragged.current=i;event.dataTransfer.effectAllowed="move";event.dataTransfer.setData("text/plain",String(i));}}
          onDragEnd={()=>{dragged.current=undefined;}}
          onDragOver={event=>{if(!pending&&dragged.current!==undefined){event.preventDefault();event.dataTransfer.dropEffect="move";}}}
          onDrop={event=>{const from=dragged.current;dragged.current=undefined;if(from===undefined||pending)return;event.preventDefault();move(from,i);}}>
          <p>{tr("Ветвь ИЛИ")} {i+1}: {group.predicates.length} {tr("условий И")}</p>
          {group.source&&<p>{tr("Источник")}: {sourceLabel(group.source,locale)}</p>}
          {(group.taskSubject||group.taskPriority||group.taskDue)?<p>{tr("Название задачи ветви")}: {group.taskSubject||tr("Как в правиле")} · {group.taskPriority?tr(actionPriorityLabel(group.taskPriority)):tr("Как в правиле")} · {group.taskDue?group.taskDue+" "+tr("сек."):tr("Как в правиле")}</p>:null}
          <ul aria-label={tr("Условия ветви")+" "+(i+1)}>{group.predicates.map((predicate,j)=><li key={j}>
            {conditionDescription(predicate.field,predicate.operator,predicate.value,predicate.negate,locale)}
          </li>)}</ul>
          <Button type="button" variant="secondary" disabled={pending}
            onClick={()=>onCopy(i)}>{tr("Копировать ветвь")} {i+1}</Button>{" "}
          <Button type="button" variant="secondary" disabled={pending||draft.groups.length===1}
            onClick={()=>onRemove(i)}>{tr("Удалить ветвь")} {i+1}</Button>{" "}
          <Button type="button" variant="secondary" disabled={pending||i===0}
            onClick={()=>move(i,i-1)}>{tr("Переместить ветвь")} {i+1} {tr("раньше")}</Button>{" "}
          <Button type="button" variant="secondary" disabled={pending||i===draft.groups.length-1}
            onClick={()=>move(i,i+1)}>{tr("Переместить ветвь")} {i+1} {tr("позже")}</Button>
        </div>)}
      </div>}
      {draft.groups.length>1&&<p>{tr("Перетащите ветвь или используйте кнопки перемещения. Порядок проверок сохраняется; логика И/ИЛИ не меняется.")}</p>}
      <div style={lanes}>
        <p>{tr("Совпадение → продолжить")}</p>
        <p>{tr("Ложь или неизвестно → без действия")}</p>
      </div>
    </div>
    {arrow}
    <div style={tile}>
      <p>{tr("Условия допуска к исполнению (все применимые ограничения)")}</p>
      <div style={lanes}>
        <div style={tile}><Button type="button" variant="secondary" onClick={()=>onFocus("wait")}>{tr("Узел ожидания")}</Button>
          <p>{Number(draft.wait)>0?draft.wait+" "+tr("сек."):tr("Без отдельного ожидания")}</p></div>
        <div style={tile}><Button type="button" variant="secondary" onClick={()=>onFocus("approval")}>{tr("Узел согласования")}</Button>
          <p>{gated?tr(approvalModeLabel(draft.approval)):tr("Без согласования")}</p>
          {gated&&<><div style={draft.approval===AutomationApprovalMode.PARALLEL?lanes:{display:"grid",gap:8}}>
            <div style={tile}>{draft.firstApprover||tr("Первый согласующий не выбран")}</div>
            {draft.approval!==AutomationApprovalMode.SINGLE&&<div style={tile}>
              {draft.secondApprover||tr("Второй согласующий не выбран")}</div>}
          </div><p>{draft.approval===AutomationApprovalMode.PARALLEL?(draft.joinAny?tr("Объединение ANY: одного достаточно"):tr("Объединение ALL: оба обязательны")):
            draft.approval===AutomationApprovalMode.SERIAL?tr("Последовательное одобрение"):tr("Одно одобрение")}</p>
          <p>{tr("Отклонение или истечение → без действия")}</p></>}
        </div>
      </div>
    </div>
    {arrow}
    {!draft.omitPrimaryTask&&<div style={tile} draggable={!pending&&!lockedActions}
      onDragStart={event=>{if(lockedActions||pending)return;draggedAction.current="primary";event.dataTransfer.effectAllowed="link";event.dataTransfer.setData("text/plain","primary");}}
      onDragEnd={()=>{draggedAction.current=undefined;}}>
      <Button type="button" variant="secondary" onClick={()=>onFocus("task")}>{tr("Узел действия: создать задачу")}</Button>
      <p>{draft.subject||tr("Укажите название задачи")}</p>
      <p>{draft.assigneeLabel||tr("Выберите исполнителя")} · {tr(actionPriorityLabel(draft.priority))}</p>
      {Number(draft.reminder)>0&&<p>{tr("Напоминание")}: {draft.reminder} {tr("сек.")}</p>}
      <Button type="button" variant="secondary" onClick={()=>onFocus("retry")}>{tr("Настроить повторы")}</Button>
      <p>{tr("Не более {n} попыток с исходной квитанцией.",{n:Number(draft.attempts)>0?draft.attempts:"5"})}</p>
    </div>}
    {draft.actions.length>0&&<section aria-label={tr("Связи действий")} style={{marginBlock:12}}>
      <p>{tr("Перетащите предшествующее действие на другое или выберите его из списка. Связи проверяются сервером перед публикацией.")}</p>
      <div style={lanes}>{draft.actions.map((node,index)=>{
        const key=node.key.trim(),dependencies=dependencyKeys(node.dependencies);
        const available=predecessors.filter(candidate=>candidate!==key&&!dependencies.includes(candidate));
        return <div key={index} style={tile} role="group" aria-label={tr("Действие графа")+" "+(index+1)}
          draggable={!pending&&!lockedActions&&key!=="primary"&&predecessors.includes(key)}
          onDragStart={event=>{if(pending||lockedActions||key==="primary"||!predecessors.includes(key))return;draggedAction.current=key;event.dataTransfer.effectAllowed="link";event.dataTransfer.setData("text/plain",key);}}
          onDragEnd={()=>{draggedAction.current=undefined;}}
          onDragOver={event=>{if(!pending&&!lockedActions&&draggedAction.current!==undefined&&available.includes(draggedAction.current)){event.preventDefault();event.dataTransfer.dropEffect="link";}}}
          onDrop={event=>{const from=draggedAction.current;draggedAction.current=undefined;if(pending||lockedActions||from===undefined||!available.includes(from))return;event.preventDefault();onConnect(from,index);}}>
          <p>{key||tr("Ключ ещё не задан")} · {node.subject||tr("Укажите название задачи")}</p>
          <Button type="button" variant="secondary" onClick={()=>onFocusAction(index)}>{tr("Изменить параметры действия")}</Button>
          {node.waitForCompletion&&<p>{tr(node.completionJoinAny?"Достаточно завершения любой предыдущей задачи":"Ждать завершения предыдущих задач")}</p>}
          {Number(node.startAfter)>0&&<p>{tr("Начало действия (секунды от запуска)")}: {node.startAfter}</p>}
          <p>{tr("Ответственный действия")}: {node.owner?(node.owner.startsWith("team:")?tr("Команда")+": "+node.owner.slice(5):node.owner):tr("Как в правиле")}</p>
          <p>{tr("Напоминание")}: {node.reminder===""?tr("Как в правиле"):node.reminder+" "+tr("сек.")}</p>
          {dependencies.length===0?<p>{tr("Нет предшественников")}</p>:
            <ul aria-label={tr("Предшественники")}>{dependencies.map((dependency,i)=><li key={i}>
              {dependency}{!predecessors.includes(dependency)&&" · "+tr("Неподтверждённая ссылка")}{" "}
              <Button type="button" variant="secondary" disabled={pending||lockedActions} onClick={()=>onDisconnect(dependency,index)}>{tr("Удалить связь")} {dependency}</Button>
            </li>)}</ul>}
          <SelectField label={tr("Добавить предшественника")} value="" disabled={pending||lockedActions||available.length===0}
            onChange={event=>{if(available.includes(event.target.value))onConnect(event.target.value,index);}}>
            <option value="">—</option>{available.map(candidate=><option key={candidate} value={candidate}>{candidate}</option>)}
          </SelectField>
        </div>;
      })}</div>
    </section>}
    <p>{tr("Другие действия и произвольные связи не поддерживаются текущим механизмом исполнения. Повтор — штатная ограниченная попытка, а не произвольный цикл.")}</p>
  </section>;
}
function simulationOutcome(value:AutomationConditionOutcome) {
  switch(value) {
    case AutomationConditionOutcome.MATCHED:return "Условия выполнены";
    case AutomationConditionOutcome.FALSE:return "Условия не выполнены";
    case AutomationConditionOutcome.UNKNOWN:return "Недостаточно данных";
    default:return "Условия не оценивались";
  }
}
type RuleDraftInput=Parameters<typeof api.automations.putAutomationRule>[0];

// Publish a status-only revision from the exact readback, not from editor
// state or reconstructed condition labels. The original owner validates CAS,
// authority, references and receipts as for any other publication.
function ruleDefinitionInput(rule:AutomationRule) {
  return {
    ruleId:rule.ruleId,trigger:rule.trigger,enabled:rule.enabled,retired:rule.retired,
    taskSubject:rule.taskSubject,taskPriority:rule.taskPriority,assigneeEmail:rule.assigneeEmail,ownerTeamId:rule.ownerTeamId,dueAfterSeconds:rule.dueAfterSeconds,reminderAfterSeconds:rule.reminderAfterSeconds,
    actionSourceRuleId:rule.actionSourceRuleId,actionSourceVersion:rule.actionSourceVersion,draftActions:rule.draftActions,omitPrimaryTask:rule.omitPrimaryTask,
    ...(rule.processMetadata?{processMetadata:rule.processMetadata}:{}),
    ...(rule.approvalPolicy?{approvalPolicy:rule.approvalPolicy}:{}),
    ...(rule.conditions?{conditions:rule.conditions}:{}),
    waitAfterSeconds:rule.waitAfterSeconds,overdueGraceSeconds:rule.overdueGraceSeconds,retryAttemptLimit:rule.retryAttemptLimit,
    retryDelaySeconds:rule.retryDelaySeconds,waitCalendarId:rule.waitCalendarId,
    waitCalendarVersion:rule.waitCalendarVersion,scheduleAccountId:rule.scheduleAccountId,
    scheduleStartMillis:rule.scheduleStartMillis,scheduleIntervalSeconds:rule.scheduleIntervalSeconds,
    scheduleCalendarFrequency:rule.scheduleCalendarFrequency,scheduleCalendarInterval:rule.scheduleCalendarInterval,
    scheduleCalendarCount:rule.scheduleCalendarCount,scheduleTimezone:rule.scheduleTimezone,
    scheduleLocalStart:rule.scheduleLocalStart,importAccountId:rule.importAccountId
  } satisfies RuleDraftInput;
}
function lifecycleInput(rule:AutomationRule,key:string,retire=false):RuleDraftInput {
  return {...ruleDefinitionInput(rule),enabled:!retire&&!rule.enabled,retired:retire,
    precondition:{idempotencyKey:key,expectedVersion:rule.version}};
}

function RuleProfileDownload({rule,locale,pending}:{rule:AutomationRule;locale:string;pending:boolean}){
  const [error,setError]=useState("");
  return <><Button type="button" variant="secondary" disabled={pending||!rule.definitionDigest}
    onClick={()=>{try{
      downloadCsv(new TextEncoder().encode(exportAutomationProfile(rule)),"crm-automation-"+rule.ruleId+"-"+rule.version.toString()+".json","application/json;charset=utf-8");
      setError("");
    }catch(cause){setError(processReadError(cause,locale));}}}>{processText(locale,"Скачать определение правила")}</Button>
    {error&&<p role="alert">{error}</p>}</>;
}

function PortableRuleImport({locale,pending,onSave}:{locale:string;pending:boolean;
  onSave:(candidate:RuleDraftInput,base:bigint,draftVersion:bigint|undefined,digest:string)=>void}){
  const tr=(source:string)=>processText(locale,source);
  const [rule,setRule]=useState<AutomationRule>();
  const [base,setBase]=useState("0"),[draft,setDraft]=useState("0");
  const [verified,setVerified]=useState<AutomationRule>();
  const [error,setError]=useState(""),[busy,setBusy]=useState(false);
  const generation=useRef(0);
  const versionValid=(value:string)=>/^(0|[1-9][0-9]{0,15})$/.test(value)&&BigInt(value)<=9_007_199_254_740_990n;
  const clear=()=>{generation.current++;setVerified(undefined);setError("");setBusy(false);};
  const load=async(file:File)=>{
    clear();const request=generation.current;setRule(undefined);setBusy(true);
    try{
      if(file.size>256*1024)throw Error(tr("Неверная версия или файл определения."));
      const profile=parseAutomationProfile(await file.text());
      if(request===generation.current)setRule(profile.sourceRule);
    }catch(cause){if(request===generation.current)setError(processReadError(cause,locale));}
    finally{if(request===generation.current)setBusy(false);}
  };
  const validate=async()=>{
    if(!rule||!versionValid(base)||!versionValid(draft))return;
    clear();const request=generation.current;setBusy(true);
    try{
      const result=await api.automations.previewAutomationDraft({
        candidate:ruleDefinitionInput(rule),baseVersion:BigInt(base),expectedDefinitionDigest:rule.definitionDigest
      });
      if(request!==generation.current)return;
      if(!result.candidate||result.candidate.definitionDigest!==rule.definitionDigest)
        throw Error(tr("Неверная версия или файл определения."));
      setVerified(result.candidate);
    }catch(cause){if(request===generation.current)setError(processReadError(cause,locale));}
    finally{if(request===generation.current)setBusy(false);}
  };
  return <section aria-label={tr("Перенос определения правила")}>
    <h3>{tr("Перенос определения правила")}</h3>
    <p>{tr("Пакет содержит ссылки на сотрудников, записи и версии зависимостей. Используйте только разрешённую целевую среду. ID и содержимое не переназначаются автоматически.")}</p>
    <label>{tr("Файл определения правила")} <input type="file" accept=".json,application/json" disabled={pending||busy}
      onChange={event=>{const file=event.target.files?.[0];event.target.value="";if(file)void load(file);}}/></label>
    {rule&&<>
      <p>{rule.ruleId} · {rule.taskSubject} · {rule.version.toString()}</p>
      <p><code>{rule.definitionDigest}</code></p>
      <p>{tr(rule.enabled?"При публикации правило будет активным.":"При публикации правило останется отключённым.")}</p>
      <TextField type="number" label={tr("Версия публикации в целевой организации (0 — новое правило)")} value={base} disabled={pending||busy}
        onChange={event=>{clear();setBase(event.target.value);}}/>
      <TextField type="number" label={tr("Последний черновик в целевой организации (0 — нет)")} value={draft} disabled={pending||busy}
        onChange={event=>{clear();setDraft(event.target.value);}}/>
      <Button type="button" variant="secondary" disabled={pending||busy||!versionValid(base)||!versionValid(draft)} onClick={()=>void validate()}>{tr("Проверить точное определение")}</Button>
      {verified&&<><p role="status" data-automation-profile-digest={verified.definitionDigest}>{tr("Определение проверено без записи.")}</p>
        <DefinitionDependencies rule={verified} locale={locale}/>
        <Button type="button" disabled={pending||busy} onClick={()=>{
          onSave(ruleDefinitionInput(verified),BigInt(base),draft==="0"?undefined:BigInt(draft),verified.definitionDigest);
          setVerified(undefined);
        }}>{tr("Сохранить проверенное определение в черновик")}</Button>
        <p>{tr("Публикация не выполнена. Для активации используйте сохранённый черновик.")}</p></>}
    </>}
    {error&&<p role="alert">{error}</p>}
  </section>;
}

function RuleLifecycle({rule,pending,onPublish,locale}:{rule:AutomationRule;pending:boolean;onPublish:(retire:boolean)=>void;locale:string}) {
  const [confirm,setConfirm]=useState<"toggle"|"retire"|undefined>();
  const tr=(source:string,parameters?:Record<string,string>)=>processText(locale,source,parameters);
  if(rule.retired)return <p>{tr("Правило нельзя снова активировать. История сохраняется; для новой работы создайте клон.")}</p>;
  return <section lang={locale} aria-label={tr("Управление активностью правила")}>
    <Button variant="secondary" disabled={pending} onClick={()=>setConfirm(confirm==="toggle"?undefined:"toggle")}>
      {tr(rule.enabled?"Приостановить правило":"Возобновить правило")}
    </Button>
    <Button variant="secondary" disabled={pending} onClick={()=>setConfirm(confirm==="retire"?undefined:"retire")}>{tr("Вывести правило из эксплуатации")}</Button>
    {confirm&&<div role="group" aria-label={tr("Подтверждение изменения активности")}>
      <p>{tr(confirm==="retire"?"Правило нельзя снова активировать. История сохраняется; для новой работы создайте клон.":rule.enabled?
        "Новые запуски по этому правилу будут запрещены. Незавершённые запуски не получают новых прав; уже записанные квитанции доступны для восстановления.":
        "Новая версия будет активна после проверки полномочий и зависимостей.")}</p>
      <p>{tr("Будет опубликована новая версия на основе версии {n} без изменения остальных настроек. Сохранённые черновики могут потребовать переноса на новую основу.",{n:rule.version.toString()})}</p>
      <Button disabled={pending} onClick={()=>{setConfirm(undefined);onPublish(confirm==="retire");}}>
        {tr(confirm==="retire"?"Подтвердить вывод из эксплуатации":rule.enabled?"Подтвердить приостановку":"Подтвердить возобновление")}
      </Button>{" "}
      <Button variant="secondary" disabled={pending} onClick={()=>setConfirm(undefined)}>{tr("Не изменять активность")}</Button>
    </div>}
  </section>;
}
type SimulationRule=Pick<AutomationRule,"ruleId"|"version"|"trigger"|"scheduleStartMillis">&
  Partial<Pick<AutomationRule,"conditions"|"draftActions"|"omitPrimaryTask">>&{conditionLabels?:string[][]};

// The trace presents returned evaluator evidence; it never evaluates predicates
// or infers whether a real approval, wait or Task write has been performed.
function SimulationTrace({result,rule,locale,omitPrimary}:{result:SimulateAutomationRuleResponse;rule:SimulationRule;locale:string;omitPrimary:boolean}){
  const tr=(source:string,parameters?:Record<string,string>)=>processText(locale,source,parameters);
  const [step,setStep]=useState(0);
  const labels=rule.conditionLabels??rule.conditions?.anyOf.map(group=>group.allOf.map(predicate=>
    conditionDescription(predicate.field,predicate.operator,predicate.textOperand??predicate.integerOperand?.toString()??"",predicate.negate,locale)))??[];
  const steps=[
    {title:tr("Источник"),content:<p>{tr(triggerLabel(rule.trigger))} · {tr("версия правила")} {result.version.toString()} · {result.synthetic?tr("Синтетический вход"):tr("Доступная исходная запись")}. {result.eligibility===AutomationSimulationEligibility.RULE_DISABLED?tr("Правило отключено"):result.eligibility===AutomationSimulationEligibility.SOURCE_INELIGIBLE?tr("Источник не подходит"):tr("Источник принят для оценки")}</p>},
    ...result.conditionEvidence.map((group,index)=>({
      title:tr("Группа")+" "+(index+1),
      content:<ol>{group.predicateOutcomes.map((outcome,predicateIndex)=><li key={predicateIndex}>
        {labels[index]?.[predicateIndex]??(tr("Условие")+" "+(predicateIndex+1))}: {tr(simulationOutcome(outcome))}
      </li>)}</ol>
    })),
    {title:tr("План действия"),content:<>
      <p>{result.actionPlanned?(omitPrimary?tr("Процесс без создания основной задачи"):tr("Запланировано создание задачи:")+" "+result.taskSubject+" · "+(result.ownerTeamId?tr("Команда")+": "+result.ownerTeamId:result.assigneeEmail)+" · "+tr(actionPriorityLabel(result.taskPriority))):tr("Действие не планируется.")}</p>
      {result.hypotheticalEffects.length>0&&<ol>{result.hypotheticalEffects.map(effect=><li key={effect.key}>
        {tr(taskOperationLabel(effect.kind))} · {effect.subject} · {effect.capabilityMethod} · v{effect.capabilityVersion}
        {effect.kind!==AutomationActionKind.CREATE_TASK&&effect.kind!==AutomationActionKind.UNSPECIFIED&&<p>{tr("Целевой ресурс")}: {effect.resourceId} · {tr("Версия")} {effect.expectedResourceVersion.toString()}</p>}
      </li>)}</ol>}
      <p>{result.actionPlanned?tr("Ожидание:")+" "+result.waitAfterSeconds.toString()+" "+tr("сек.")+" · "+(result.approvalRequired?tr("нужно согласование"):tr("без согласования")):tr("Эффект отсутствует.")}</p>
      <p>{tr("Проверка полномочий и зависимостей приведена выше. Ни один шаг исполнения не выполнен.")}</p>
    </>}
  ];
  const current=steps[step]??steps[0];
  return <section lang={locale} aria-label={tr("Пошаговая трасса симуляции")}>
    <h4>{tr("Пошаговая трасса симуляции")}</h4>
    <p>{tr("Результаты одного ответа сервера. Переключение шагов не повторяет запрос.")}</p>
    <div aria-live="polite">
      <p>{tr("Шаг {n} из {total}:",{n:String(step+1),total:String(steps.length)})} <strong>{current?.title}</strong></p>
      {current?.content}
    </div>
    <Button type="button" variant="secondary" disabled={step===0} onClick={()=>setStep(value=>Math.max(0,value-1))}>{tr("Предыдущий шаг")}</Button>{" "}
    <Button type="button" variant="secondary" disabled={step>=steps.length-1} onClick={()=>setStep(value=>Math.min(steps.length-1,value+1))}>{tr("Следующий шаг")}</Button>
  </section>;
}

function DefinitionDependencies({rule,locale}:{rule:AutomationRule;locale:string}){
  const tr=(source:string,parameters?:Record<string,string>)=>processText(locale,source,parameters);
  const approval=rule.approvalPolicy;
  const destination=rule.scheduleAccountId||rule.importAccountId;
  return <section lang={locale} aria-label={tr("Зависимости проверенной версии")}>
    <h4>{tr("Зависимости проверенной версии")}</h4>
    <dl>
      <div><dt>{tr("Событие запуска")}</dt><dd>{tr(triggerLabel(rule.trigger))}</dd></div>
      {rule.actionSourceRuleId&&<div><dt>{tr("Шаблон действия")}</dt><dd>{rule.actionSourceRuleId} · v{rule.actionSourceVersion.toString()}</dd></div>}
      {destination&&<div><dt>{tr("Клиент назначения")}</dt><dd>{destination}</dd></div>}
      {rule.waitCalendarId&&<div><dt>{tr("Рабочий календарь")}</dt><dd>{rule.waitCalendarId} · v{rule.waitCalendarVersion.toString()}</dd></div>}
      {approval&&<div><dt>{tr("Согласующие")}</dt><dd>{[approval.firstApprover,approval.secondApprover,approval.escalationApprover].filter(Boolean).join(" · ")}</dd></div>}
      {rule.conditions?.anyOf.map((group,index)=>group.source?<div key={index}><dt>{tr("Источник группы {number}",{number:String(index+1)})}</dt><dd>{sourceLabel(group.source,locale)} · {tr("Снимок источника закреплён")}</dd></div>:null)}
    </dl>
    <h5>{tr("Заявленные действия определения")}</h5>
    {rule.omitPrimaryTask&&<p>{tr("Процесс без создания основной задачи")}</p>}
    <ul>
      {!rule.omitPrimaryTask&&<li>
        primary · {tr("Activities v2 · создание задачи штатным владельцем")}
        <p>{tr("Исполнитель из правила")}: {rule.ownerTeamId?tr("Команда")+": "+rule.ownerTeamId:rule.assigneeEmail}</p>
      </li>}
      {rule.draftActions.map(node=>{
        // Display the documented typed defaults, without evaluating eligibility.
        const creates=node.kind===AutomationActionKind.CREATE_TASK||node.kind===AutomationActionKind.UNSPECIFIED;
        return <li key={node.key}>
          <strong>{node.key} · {tr(taskOperationLabel(node.kind))}</strong>
          {node.existingTask&&<p>{tr("Начальная версия выбранного ресурса")}: {node.existingTask.taskId} · v{node.existingTask.version.toString()}</p>}
          {node.approveQuote?<p>{tr("Целевой ресурс")}: {node.approveQuote.quoteId} · {tr("Редакция предложения")} {node.approveQuote.quoteRevision.toString()} · v{node.approveQuote.quoteVersion.toString()}</p>:!creates&&!node.existingTask&&<p>{tr("Целевой ресурс")}: {node.targetActionKey||"primary"}</p>}
          <p>{tr("Зависимости действия")}: {node.dependsOn.join(", ")||tr("Нет зависимостей")}</p>
          {node.ownerTeamId||node.assigneeEmail?<p>{tr("Явный исполнитель")}: {node.ownerTeamId?tr("Команда")+": "+node.ownerTeamId:node.assigneeEmail}</p>:
            creates?<p>{tr("Исполнитель из правила")}: {rule.ownerTeamId?tr("Команда")+": "+rule.ownerTeamId:rule.assigneeEmail}</p>:null}
          {node.approvalPolicy&&<p>{tr("Согласующие")}: {[node.approvalPolicy.firstApprover,node.approvalPolicy.secondApprover,node.approvalPolicy.escalationApprover].filter(Boolean).join(" · ")}</p>}
        </li>;
      })}
    </ul>
    <p>{tr("Права и факты проверяются при исполнении. Валидация не исполняет действия и не предоставляет дополнительных прав. Симуляция показывает точные операции и версии ресурсов для выбранного события.")}</p>
  </section>;
}
function RuleSimulation({rule,interactionId,draft,locale}:{rule:SimulationRule;interactionId:string;draft?:RuleDraftInput;locale:string}) {
  const tr=(source:string,parameters?:Record<string,string>)=>processText(locale,source,parameters);
  const interaction=rule.trigger===AutomationTrigger.INTERACTION_CREATED;
  const changed=rule.trigger===AutomationTrigger.DEAL_CHANGED;
  const deal=changed||rule.trigger===AutomationTrigger.DEAL_CREATED;
  const caseAssignment=rule.trigger===AutomationTrigger.CASE_ASSIGNMENT_CHANGED;
  const taskAssignment=rule.trigger===AutomationTrigger.TASK_ASSIGNMENT_CHANGED;
  const assignment=caseAssignment||taskAssignment;
  const realAssignment=taskAssignment&&(draft?.draftActions??rule.draftActions??[]).some(node=>node.targetActionKey==="source-task");
  const omitPrimary=draft?.omitPrimaryTask??rule.omitPrimaryTask??false;
  const health=rule.trigger===AutomationTrigger.HEALTH_THRESHOLD_CROSSED;
  const imported=rule.trigger===AutomationTrigger.IMPORT_FINISHED;
  const schedule=rule.trigger===AutomationTrigger.SCHEDULE_DUE;
  const overdue=rule.trigger===AutomationTrigger.TASK_OVERDUE;
  const needsAccount=deal||assignment||health;
  const [open,setOpen]=useState(!!draft);
  const [sourceId,setSourceId]=useState(interaction?interactionId:"");
  const [accountId,setAccountId]=useState("");
  const [version,setVersion]=useState(changed||assignment?"2":"1");
  const [previousAssignee,setPreviousAssignee]=useState("");
  const [currentAssignee,setCurrentAssignee]=useState("");
  const [previousTeam,setPreviousTeam]=useState("");
  const [currentTeam,setCurrentTeam]=useState("");
  const [previousBand,setPreviousBand]=useState("watch");
  const [currentBand,setCurrentBand]=useState("at_risk");
  const [previousScore,setPreviousScore]=useState("63");
  const [currentScore,setCurrentScore]=useState("40");
  const [importOutcome,setImportOutcome]=useState("partial");
  const [total,setTotal]=useState("10");
  const [succeeded,setSucceeded]=useState("9");
  const [invalid,setInvalid]=useState("1");
  const [checkpoint,setCheckpoint]=useState("10");
  const [occurrence,setOccurrence]=useState(rule.scheduleStartMillis.toString());
  const [action,setAction]=useState("moved");
  const [previousStage,setPreviousStage]=useState("");
  const [stage,setStage]=useState("");
  const [previousStatus,setPreviousStatus]=useState("");
  const [status,setStatus]=useState("");
  const [trialNodes,setTrialNodes]=useState<{key:string;dependencies:string;subject:string}[]>([]);
  const [result,setResult]=useState<SimulateAutomationRuleResponse>();
  const [error,setError]=useState("");
  const [busy,setBusy]=useState(false);
  if(!interaction&&!deal&&!assignment&&!health&&!imported&&!schedule&&!overdue)return null;
  const simulate=async()=>{
    setBusy(true);setError("");setResult(undefined);
    try {
      const response=await api.automations.simulateAutomationRule({
        ruleId:rule.ruleId,version:rule.version,
        ...(draft?{draft,hypotheticalActions:draft.draftActions?.length?[]:trialNodes.map(node=>({
          key:node.key.trim(),dependsOn:node.dependencies.split(",").map(key=>key.trim()).filter(Boolean),subject:node.subject.trim()
        }))}:{}),
        ...(interaction?{interactionId:sourceId.trim()}:overdue?{overdueTaskId:sourceId.trim()}:
          schedule?{scheduleOccurrenceMillis:BigInt(occurrence)}:health?{health:{
            snapshotId:sourceId.trim(),accountId:accountId.trim(),previousBand,currentBand,
            previousScore:BigInt(previousScore),currentScore:BigInt(currentScore)
          }}:imported?{importResult:{
            jobId:sourceId.trim(),sourceVersion:BigInt(version),outcome:importOutcome,
            totalRows:BigInt(total),succeededRows:BigInt(succeeded),invalidRows:BigInt(invalid),checkpoint:BigInt(checkpoint)
          }}:assignment?{[caseAssignment?"caseAssignment":"taskAssignment"]:{
            recordId:sourceId.trim(),accountId:accountId.trim(),sourceVersion:BigInt(version),
            ...(!realAssignment?{
              ...(previousStage.trim()?{previousAssignment:previousStage.trim()}:{}),
              ...(stage.trim()?{currentAssignment:stage.trim()}:{}),
              ...(previousAssignee.trim()?{previousAssignee:previousAssignee.trim()}:{}),
              ...(currentAssignee.trim()?{currentAssignee:currentAssignee.trim()}:{}),
              ...(previousTeam.trim()?{previousTeam:previousTeam.trim()}:{}),
              ...(currentTeam.trim()?{currentTeam:currentTeam.trim()}:{}),
            }:{}),
          }}:{deal:{
          dealId:sourceId.trim(),accountId:accountId.trim(),sourceVersion:BigInt(version),
          ...(changed?{change:{action,stageId:stage.trim(),status:status.trim(),
            ...(previousStage.trim()?{previousStageId:previousStage.trim()}:{}),
            ...(previousStatus.trim()?{previousStatus:previousStatus.trim()}:{}),
          }}:{})
        }})
      });
      setResult(response);
    } catch (failure) {
      setError(processReadError(failure,locale));
    } finally {setBusy(false);}
  };
  return <section aria-label={tr(draft?"Симуляция черновика":"Симуляция правила")}>
    <Button variant="secondary" onClick={()=>setOpen(value=>!value)}>
      {tr(open?"Скрыть симуляцию":"Симуляция правила")}
    </Button>
    {open&&<form aria-label={tr(draft?"Проверка черновика без записи":"Проверка без записи")} onChange={()=>{setResult(undefined);setError("");}}
      onSubmit={event=>{event.preventDefault();void simulate();}}>
      <p>{tr(draft?"Проверка неопубликованного черновика (предполагаемая версия {n})":"Проверка версии {n}",{n:(draft?rule.version+1n:rule.version).toString()})} {tr("без создания запуска, задачи или квитанции.")}{" "}
        {tr(interaction?"Используйте доступное взаимодействие.":overdue?"Используйте доступную задачу; повторная обработка зависит от журнала исполнений.":schedule?"Проверяется условное наступление выбранного времени, не очередь исполнения.":realAssignment?"Укажите задачу, клиента и версию назначения. Факты берутся из исходной квитанции.":"Введите синтетические факты; они не меняют исходные записи.")}</p>
      {!schedule&&<TextField label={tr(interaction?"Взаимодействие для симуляции":overdue||realAssignment?"ID задачи":deal?"ID условной сделки":health?"ID условного снимка":imported?"ID условного импорта":"ID условной записи")} value={sourceId}
        required disabled={busy} onChange={event=>setSourceId(event.target.value)}/>}
      {needsAccount&&<TextField label={tr(realAssignment?"ID клиента исходной задачи":"ID условного клиента")} value={accountId} required disabled={busy}
          onChange={event=>setAccountId(event.target.value)}/>}
      {(deal||assignment||imported)&&<TextField label={tr("Версия события")} value={version} required disabled={busy}
          onChange={event=>setVersion(event.target.value)}/>}
      {schedule&&<TextField label={tr("Время наступления (Unix мс)")} value={occurrence} required disabled={busy}
        onChange={event=>setOccurrence(event.target.value)}/>}
      {assignment&&!realAssignment&&<>
        <TextField label={tr(caseAssignment?"Предыдущая очередь":"Предыдущий владелец")} value={previousStage} disabled={busy} onChange={event=>setPreviousStage(event.target.value)}/>
        <TextField label={tr(caseAssignment?"Текущая очередь":"Текущий владелец")} value={stage} disabled={busy} onChange={event=>setStage(event.target.value)}/>
        <TextField label={tr("Предыдущий исполнитель")} value={previousAssignee} disabled={busy} onChange={event=>setPreviousAssignee(event.target.value)}/>
        <TextField label={tr("Текущий исполнитель")} value={currentAssignee} disabled={busy} onChange={event=>setCurrentAssignee(event.target.value)}/>
        <TextField label={tr("Предыдущая команда")} value={previousTeam} disabled={busy} onChange={event=>setPreviousTeam(event.target.value)}/>
        <TextField label={tr("Текущая команда")} value={currentTeam} disabled={busy} onChange={event=>setCurrentTeam(event.target.value)}/>
      </>}
      {health&&<>
        <SelectField label={tr("Предыдущее состояние")} value={previousBand} disabled={busy} onChange={event=>setPreviousBand(event.target.value)}>
          <option value="healthy">{tr("Здоровый")}</option><option value="watch">{tr("Наблюдение")}</option><option value="at_risk">{tr("Риск")}</option>
        </SelectField>
        <SelectField label={tr("Текущее состояние")} value={currentBand} disabled={busy} onChange={event=>setCurrentBand(event.target.value)}>
          <option value="healthy">{tr("Здоровый")}</option><option value="watch">{tr("Наблюдение")}</option><option value="at_risk">{tr("Риск")}</option>
        </SelectField>
        <TextField label={tr("Предыдущая оценка")} value={previousScore} required disabled={busy} onChange={event=>setPreviousScore(event.target.value)}/>
        <TextField label={tr("Текущая оценка")} value={currentScore} required disabled={busy} onChange={event=>setCurrentScore(event.target.value)}/>
      </>}
      {imported&&<>
        <SelectField label={tr("Результат импорта")} value={importOutcome} disabled={busy} onChange={event=>setImportOutcome(event.target.value)}>
          <option value="completed">{tr("Завершён")}</option><option value="partial">{tr("Частичный")}</option><option value="rejected">{tr("Отклонён")}</option><option value="cancelled">{tr("Отменён")}</option>
        </SelectField>
        <TextField label={tr("Всего строк")} value={total} required disabled={busy} onChange={event=>setTotal(event.target.value)}/>
        <TextField label={tr("Успешные строки")} value={succeeded} required disabled={busy} onChange={event=>setSucceeded(event.target.value)}/>
        <TextField label={tr("Ошибочные строки")} value={invalid} required disabled={busy} onChange={event=>setInvalid(event.target.value)}/>
        <TextField label={tr("Обработанные строки")} value={checkpoint} required disabled={busy} onChange={event=>setCheckpoint(event.target.value)}/>
      </>}
      {changed&&<>
        <SelectField label={tr("Вид изменения")} value={action} disabled={busy} onChange={event=>setAction(event.target.value)}>
          <option value="updated">{tr("Изменение")}</option><option value="moved">{tr("Переход")}</option>
          <option value="closed">{tr("Закрытие")}</option><option value="reopened">{tr("Повторное открытие")}</option>
        </SelectField>
        <TextField label={tr("Предыдущий этап (если известен)")} value={previousStage} disabled={busy}
          onChange={event=>setPreviousStage(event.target.value)}/>
        <TextField label={tr("Текущий этап")} value={stage} required disabled={busy} onChange={event=>setStage(event.target.value)}/>
        <TextField label={tr("Предыдущий статус (если известен)")} value={previousStatus} disabled={busy}
          onChange={event=>setPreviousStatus(event.target.value)}/>
        <TextField label={tr("Текущий статус")} value={status} required disabled={busy} onChange={event=>setStatus(event.target.value)}/>
      </>}
      {draft&&!draft.draftActions?.length&&<fieldset>
        <legend>{tr("Пробный граф действий (только симуляция)")}</legend>
        <p>{tr("Граф не сохраняется и не публикуется.")} primary</p>
        {trialNodes.map((node,index)=><fieldset key={index}>
          <legend>{index+1}</legend>
          <TextField label={tr("Ключ действия")} value={node.key} disabled={busy} required
            onChange={event=>setTrialNodes(old=>old.map((n,i)=>i===index?{...n,key:event.target.value}:n))}/>
          <TextField label={tr("Зависимости (ключи через запятую)")} value={node.dependencies} disabled={busy}
            onChange={event=>setTrialNodes(old=>old.map((n,i)=>i===index?{...n,dependencies:event.target.value}:n))}/>
          <TextField label={tr("Название пробной задачи")} value={node.subject} disabled={busy} required
            onChange={event=>setTrialNodes(old=>old.map((n,i)=>i===index?{...n,subject:event.target.value}:n))}/>
          <Button type="button" variant="secondary" disabled={busy} onClick={()=>{setTrialNodes(old=>old.filter((_,i)=>i!==index));setResult(undefined);}}>{tr("Удалить пробное действие")}</Button>
        </fieldset>)}
        <Button type="button" variant="secondary" disabled={busy||trialNodes.length>=15} onClick={()=>{setTrialNodes(old=>[...old,{key:"",dependencies:"primary",subject:""}]);setResult(undefined);}}>{tr("Добавить пробное действие")}</Button>
      </fieldset>}
      <Button type="submit" disabled={busy||(!schedule&&!sourceId.trim())||(schedule&&!occurrence.trim())||(needsAccount&&!accountId.trim())}>{tr("Проверить без записи")}</Button>
      {error&&<p role="alert">{error}</p>}
      {result&&<div role="status">
        <p>{tr(result.eligibility===AutomationSimulationEligibility.RULE_DISABLED?"Правило отключено":
          result.eligibility===AutomationSimulationEligibility.SOURCE_INELIGIBLE?"Источник не подходит":simulationOutcome(result.conditionOutcome))}</p>
        <p>{tr(result.actionPlanned?(omitPrimary?"Планируются действия (не выполнены)":"Планируется создание задачи (не выполнено)"):"Действие не планируется")}</p>
        {result.actionPlanned&&!omitPrimary&&<p>{result.taskSubject} · {result.ownerTeamId?tr("Команда")+": "+result.ownerTeamId:result.assigneeEmail} · {tr(actionPriorityLabel(result.taskPriority))} · {tr("срок")} {result.dueAfterSeconds.toString()} {tr("сек.")}
          · {tr("Напоминание")} {result.reminderAfterSeconds.toString()} {tr("сек.")} · {tr("ожидание")} {result.waitAfterSeconds.toString()} {tr("сек.")} · {tr(result.approvalRequired?"нужно согласование":"без согласования")}</p>}
        {result.conditionEvidence.map((group,index)=><p key={index}>{tr("Группа")} {index+1}: {group.predicateOutcomes.map(outcome=>tr(simulationOutcome(outcome))).join(" / ")}</p>)}
        <p>{tr("Проверка зависимостей:")} {tr(result.draft?"неопубликованный черновик":result.currentRevision?"текущая версия":"историческая версия")} ·
          {tr(result.draft?"права будущего автора проверены":result.publisherAuthorized?"полномочия автора действуют":"полномочия автора не подтверждены")} ·
          {tr(result.assigneeActive?"исполнитель активен":"исполнитель недоступен")} ·
          {tr(result.approversActive?"согласующие доступны":"согласующий недоступен")}.</p>
        <p>{tr("Результат не является разрешением на исполнение. Реальный запуск заново проверит права и источник.")}</p>
        {result.hypotheticalEffects.length>0&&<section aria-label={tr("План пробного графа")}>
          <h4>{tr("План пробного графа")}</h4>
          <ol>{result.hypotheticalEffects.map(effect=><li key={effect.key}>
            <strong>{effect.key}</strong> · {effect.subject} · {tr(actionPriorityLabel(effect.priority))} · {effect.dueAfterSeconds.toString()} {tr("сек.")}
            {effect.waitForCompletion&&<p>{tr(effect.completionJoinAny?"Достаточно завершения любой предыдущей задачи":"Ждать завершения предыдущих задач")}</p>}
            {effect.startAfterSeconds>0n&&<p>{tr("Начало действия (секунды от запуска)")}: {effect.startAfterSeconds.toString()}</p>}
            <p>{tr("Операция владельца")}: {effect.capabilityMethod} · v{effect.capabilityVersion}</p>
            {effect.kind!==AutomationActionKind.CREATE_TASK&&<p>{tr("Целевой ресурс")}: {effect.resourceId} · {tr("Версия")} {effect.expectedResourceVersion.toString()} · {tr("Каждое изменение зависит от предыдущей версии задачи.")}</p>}
            {effect.descriptionPatch!==undefined&&<p>{effect.descriptionPatch||tr("Описание будет очищено")}</p>}
            {effect.clearDue&&<p>{tr("Срок будет очищен")}</p>}
            <p>{tr("Ответственный действия")}: {effect.ownerTeamId?tr("Команда")+": "+effect.ownerTeamId:effect.assigneeEmail}</p>
            <p>{tr("Напоминание")}: {effect.reminderAfterSeconds.toString()} {tr("сек.")}</p>
            <p>{tr("Базовая задержка повтора")}: {effect.retryDelaySeconds.toString()} {tr("сек.")} · {tr("Лимит попыток действия")}: {effect.attemptLimit.toString()}</p>
            <p>{effect.dependsOnTaskIds.map(id=>result.hypotheticalEffects.find(node=>node.taskId===id)?.key??id).join(", ")||tr("Нет зависимостей")}</p>
            <p>{tr(effect.approvalRequired?"нужно согласование":"без согласования")}</p>
            {effect.actionApprovalPolicy&&<p>{tr("Индивидуальное согласование действия")}: {approvalModeLabel(effect.actionApprovalPolicy.mode)} · {effect.actionApprovalPolicy.firstApprover} {effect.actionApprovalPolicy.secondApprover}</p>}
          </li>)}</ol>
        </section>}
        <SimulationTrace result={result} rule={rule} locale={locale} omitPrimary={omitPrimary}/>
      </div>}
    </form>}
  </section>;
}

type NodeApprovalDraft={mode:AutomationApprovalMode;first:string;second:string;delay:string;expiry:string;joinAny:boolean;escalationSlot:string;escalationApprover:string;escalationAfter:string};
function nodeApprovalDraft(policy?:AutomationRule["approvalPolicy"]):NodeApprovalDraft{
  return {mode:policy?.mode??AutomationApprovalMode.UNSPECIFIED,first:policy?.firstApprover??"",second:policy?.secondApprover??"",
    delay:String(policy?.delaySeconds??0n),expiry:String(policy?.expirySeconds??86400n),joinAny:policy?.joinAny??false,
    escalationSlot:String(policy?.escalationSlot??0n),escalationApprover:policy?.escalationApprover??"",escalationAfter:String(policy?.escalationAfterSeconds??0n)};
}

const actionGraphDraft=(rule:AutomationRule)=>rule.draftActions.map(node=>({kind:node.kind===AutomationActionKind.UNSPECIFIED?AutomationActionKind.CREATE_TASK:node.kind,key:node.key,dependencies:node.dependsOn.join(", "),subject:node.subject,targetActionKey:node.existingTask?"@existing-task":node.targetActionKey,existingTaskId:node.existingTask?.taskId??"",existingTaskVersion:node.existingTask?.version.toString()??"",advancePipeline:node.advanceStage?.pipelineId??"",advanceStage:node.advanceStage?.stageId??"",advanceReason:node.advanceStage?.transitionReasonCode??"",advanceChecklistVersion:node.advanceStage?.exitChecklistCatalogVersion.toString()??"0",advanceChecklistItems:node.advanceStage?.completedExitItemIds.join(", ")??"",webChatParty:node.sendWebChat?.partyId??"",webChatContact:node.sendWebChat?.contactPointId??"",webChatThread:node.sendWebChat?.threadId??"",webChatThreadVersion:node.sendWebChat?.threadVersion.toString()??"1",webChatSourceVersion:node.sendWebChat?.sourceVersion.toString()??"1",webChatGrantVersion:node.sendWebChat?.grantVersion.toString()??"1",webChatEmployee:node.sendWebChat?.employeeIdentity??"",webChatMemberVersion:node.sendWebChat?.membershipVersion.toString()??"1",webChatTemplate:node.sendWebChat?.templateId??"",webChatTemplateVersion:node.sendWebChat?.templateVersion.toString()??"1",publicationSource:node.publishOutbound?.sourceId??"",publicationParty:node.publishOutbound?.partyId??"",publicationExternal:node.publishOutbound?.externalIdSha256??"",publicationPartyVersion:node.publishOutbound?.partyVersion.toString()??"1",publicationEnvelope:node.publishOutbound?.envelopeSha256??"",publicationContract:node.publishOutbound?.contractRevision.toString()??"0",contactParty:node.queuePurposeContact?.partyId??"",contactPoint:node.queuePurposeContact?.contactPointId??"",contactPurpose:node.queuePurposeContact?.purpose??"",contactSubject:node.queuePurposeContact?.subject??"",contactAssignee:node.queuePurposeContact?.assigneeIdentity??"",contactAssigneeVersion:node.queuePurposeContact?.assigneeVersion.toString()??"1",documentId:node.changeDocument?.documentId??"",documentVersion:node.changeDocument?.documentVersion.toString()??"1",documentOriginalReceipt:node.changeDocument?.originalReceiptKey??"",documentReason:node.changeDocument?.reason??"",documentTemplate:node.createDocument?.templateId??"",documentTemplateRevision:node.createDocument?.templateRevision.toString()??"1",documentSource:node.createDocument?.sourceId??"",documentSourceVersion:node.createDocument?.sourceVersion.toString()??"1",changeCadenceId:node.changeCadence?.enrollmentId??"",changeCadenceVersion:node.changeCadence?.enrollmentVersion.toString()??"1",changeCadenceCommand:node.changeCadence?.command??AutomationCadenceChangeCommand.PAUSE,cadenceId:node.enrollCadence?.cadenceId??"",cadenceVersion:node.enrollCadence?.cadenceVersion.toString()??"1",cadenceAccount:node.enrollCadence?.accountId??"",cadenceParty:node.enrollCadence?.partyId??"",cadenceContact:node.enrollCadence?.contactPointId??"",cadenceAssignee:node.enrollCadence?.assigneeIdentity??"",cadenceTimezone:node.enrollCadence?.timezone??"UTC",cadenceRiskId:node.enrollCadence?.riskPlaybook?.playbookId??"",cadenceRiskVersion:node.enrollCadence?.riskPlaybook?.playbookVersion.toString()??"1",projectAccount:node.applyProjectTemplate?.accountId??"",projectId:node.applyProjectTemplate?.projectId??"",projectTemplate:node.applyProjectTemplate?.templateId??"",projectTemplateVersion:node.applyProjectTemplate?.templateVersion.toString()??"1",quoteId:(node.approveQuote??node.createOrder)?.quoteId??"",quoteRevision:(node.approveQuote??node.createOrder)?.quoteRevision.toString()??"1",quoteVersion:(node.approveQuote??node.createOrder)?.quoteVersion.toString()??"2",slaPolicyScope:node.escalateSla?.policyScope??false,slaAccount:node.escalateSla?.accountId??"",slaCase:node.escalateSla?.caseId??"",slaCaseVersion:node.escalateSla?.caseVersion.toString()??"1",slaVersion:node.escalateSla?.slaVersion.toString()??"1",slaPolicy:node.escalateSla?.policyId??"",slaPolicyVersion:node.escalateSla?.policyVersion.toString()??"1",slaCalendar:node.escalateSla?.calendarId??"",slaCalendarVersion:node.escalateSla?.calendarVersion.toString()??"1",slaReason:node.escalateSla?.reason??"",slaClock:node.escalateSla?.clock??AutomationSlaClock.FIRST_RESPONSE,slaPriority:node.escalateSla?.priority??CasePriority.URGENT,slaQueue:node.escalateSla?.queueId??"",slaAssignee:node.escalateSla?.assigneeIdentity??"",slaTarget:node.escalateSla?.queueId?"queue":node.escalateSla?.assigneeIdentity?"assignee":"priority",descriptionPatch:node.descriptionPatch,clearDue:node.clearDue,priority:node.priority,due:node.dueAfterSeconds.toString(),reminder:node.reminderAfterSeconds?.toString()??"",owner:node.ownerTeamId?"team:"+node.ownerTeamId:node.assigneeEmail,waitForCompletion:node.waitForCompletion,completionJoinAny:node.completionJoinAny,startAfter:node.startAfterSeconds.toString(),retry:node.retryDelaySeconds.toString(),attempts:node.retryAttemptLimit.toString(),approval:nodeApprovalDraft(node.approvalPolicy)}));

// Shared editor defaults; routing never publishes a rule.
function emptyActionDraft(omitPrimaryTask:boolean):ReturnType<typeof actionGraphDraft>[number] {
  return {kind:AutomationActionKind.CREATE_TASK,key:"",dependencies:omitPrimaryTask?"":"primary",subject:"",targetActionKey:"",existingTaskId:"",existingTaskVersion:"",advancePipeline:"",advanceStage:"",advanceReason:"",advanceChecklistVersion:"0",advanceChecklistItems:"",webChatParty:"",webChatContact:"",webChatThread:"",webChatThreadVersion:"1",webChatSourceVersion:"1",webChatGrantVersion:"1",webChatEmployee:"",webChatMemberVersion:"1",webChatTemplate:"",webChatTemplateVersion:"1",publicationSource:"",publicationParty:"",publicationExternal:"",publicationPartyVersion:"1",publicationEnvelope:"",publicationContract:"0",contactParty:"",contactPoint:"",contactPurpose:"",contactSubject:"",contactAssignee:"",contactAssigneeVersion:"1",documentId:"",documentVersion:"1",documentOriginalReceipt:"",documentReason:"",documentTemplate:"",documentTemplateRevision:"1",documentSource:"",documentSourceVersion:"1",changeCadenceId:"",changeCadenceVersion:"1",changeCadenceCommand:AutomationCadenceChangeCommand.PAUSE,cadenceId:"",cadenceVersion:"1",cadenceAccount:"",cadenceParty:"",cadenceContact:"",cadenceAssignee:"",cadenceTimezone:"UTC",cadenceRiskId:"",cadenceRiskVersion:"1",projectAccount:"",projectId:"",projectTemplate:"",projectTemplateVersion:"1",quoteId:"",quoteRevision:"1",quoteVersion:"2",slaPolicyScope:false,slaAccount:"",slaCase:"",slaCaseVersion:"1",slaVersion:"1",slaPolicy:"",slaPolicyVersion:"1",slaCalendar:"",slaCalendarVersion:"1",slaReason:"",slaClock:AutomationSlaClock.FIRST_RESPONSE,slaPriority:CasePriority.URGENT,slaQueue:"",slaAssignee:"",slaTarget:"priority",descriptionPatch:undefined,clearDue:false,priority:TaskPriority.UNSPECIFIED,due:"0",reminder:"",retry:"0",attempts:"0",owner:"",waitForCompletion:false,completionJoinAny:false,startAfter:"0",approval:nodeApprovalDraft()};
}
function quoteActionDraft(selection:QuoteReviewSelection):ReturnType<typeof actionGraphDraft>[number] {
  const draft=emptyActionDraft(true);
  return {...draft,kind:AutomationActionKind.APPROVE_QUOTE,key:"approve-quote",
    quoteId:selection.quoteId,quoteRevision:selection.quoteRevision.toString(),quoteVersion:selection.quoteVersion.toString(),
    approval:{...draft.approval,mode:AutomationApprovalMode.SINGLE}};
}

// The existing Task owner provides names, account scope and the exact revision.
function ExistingTaskPicker({accountId,taskId,version,disabled,locale,onSelect,onRefresh}:{
  accountId:string;taskId:string;version:string;disabled:boolean;locale:string;
  onSelect:(taskId:string,version:string)=>void;
  onRefresh:(taskId:string,version:string)=>void;
}){
  const tr=(source:string)=>processText(locale,source);
  const [cursor,setCursor]=useState("");
  const [search,setSearch]=useState("");
  const query=useQuery(useCallback((signal:AbortSignal)=>accountId
    ?api.tasks.listTasks({accountId,status:TaskStatus.OPEN,search,page:{pageSize:25,pageToken:cursor}},{signal})
    :Promise.resolve(undefined),[accountId,search,cursor]));
  const selected=useQuery(useCallback(async(signal:AbortSignal)=>{
    if(!accountId||!taskId)return undefined;
    const task=(await api.tasks.getTask({taskId},{signal})).task;
    if(!task||task.accountId!==accountId)throw Error("Задача недоступна для выбранного клиента.");
    return task;
  },[accountId,taskId]));
  const current=selected.data;
  const matchesRevision=current?.version.toString()===version;
  return <div>
    {!accountId?<p>{tr("Выберите клиента в расписании, импорте или во всех ветвях условий.")}</p>:<>
      <SearchField label={tr("Найти открытую задачу")} onSearch={text=>{setSearch(text);setCursor("");}}/>
      <SelectField label={tr("Существующая задача")} value="" required={!taskId||!version}
        disabled={disabled||query.busy||!!query.error} onChange={event=>{
          const task=query.data?.tasks.find(item=>item.taskId===event.target.value);
          if(task?.accountId===accountId&&task.status===TaskStatus.OPEN)onSelect(task.taskId,task.version.toString());
        }}>
        <option value="">{tr("Выберите задачу")}</option>
        {query.data?.tasks.map(task=><option key={task.taskId} value={task.taskId}>{task.subject} · v{task.version.toString()}</option>)}
      </SelectField>
      <QueryNotice query={query}/>
      {!query.busy&&!query.error&&query.data?.tasks.length===0&&<p>{tr("Открытых задач нет.")}</p>}
      {query.data?.pageInfo?.nextPageToken&&<Button variant="secondary" disabled={disabled||query.busy}
        onClick={()=>setCursor(query.data?.pageInfo?.nextPageToken??"")}>{tr("Другие задачи")}</Button>}
      {cursor&&<Button variant="secondary" disabled={disabled||query.busy} onClick={()=>setCursor("")}>{tr("В начало задач")}</Button>}
    </>}
    {taskId&&<div>
      <p>{tr("Закреплённая версия задачи")}: {matchesRevision?current?.subject:taskId} · v{version}</p>
      {accountId&&<>
        <Button type="button" variant="secondary" disabled={disabled||selected.busy}
          onClick={()=>void selected.reload()}>{tr("Проверить актуальную версию задачи")}</Button>
        <QueryNotice query={selected}/>
      </>}
      {current&&current.status!==TaskStatus.OPEN&&<p>{tr("Задача больше не открыта. Выберите другую задачу.")}</p>}
      {current&&!matchesRevision&&<>
        <p>{tr("Текущая задача")}: {current.subject} · v{current.version.toString()}</p>
        <p>{tr("Текущая версия отличается. Правило не будет автоматически изменено.")}</p>
        <Button variant="secondary" disabled={disabled||selected.busy||!!selected.error||current.status!==TaskStatus.OPEN}
          onClick={()=>onRefresh(current.taskId,current.version.toString())}>{tr("Использовать текущую версию во всех действиях этой задачи")} · v{current.version.toString()}</Button>
      </>}
    </div>}
  </div>;
}

export function AutomationScreen({initialRuleId="",initialInteractionId="",initialScheduleAccountId="",locale="ru-RU",initialHistoryView="",workspace,initialRun,initialQuoteReview}:{initialRuleId?:string;initialInteractionId?:string;initialScheduleAccountId?:string;locale?:string;initialHistoryView?:string;workspace?:WorkspaceSettings|undefined;initialRun?:AutomationRunSelection;initialQuoteReview?:QuoteReviewSelection}) {
  const processTextLabel=workspace?.values?.processTextField??"";
  const processTextMaxLength=workspace?.values?.processTextMaxLength??240;
  const processNumberLabel=workspace?.values?.processNumberField??"";
  const processNumberMin=workspace?.values?.processNumberMin??0;
  const processNumberMax=workspace?.values?.processNumberMax??1_000_000;
  const tr=(source:string,parameters?:Record<string,string>)=>processText(locale,source,parameters);
  const [ruleCursor,setRuleCursor]=useState("");
  const [ruleSearch,setRuleSearch]=useState("");
  const [ruleLifecycle,setRuleLifecycle]=useState(AutomationRuleLifecycle.UNSPECIFIED);
  const [runCursor,setRunCursor]=useState("");
  const [editing,setEditing]=useState<AutomationRule>();
  const [previewDraft,setPreviewDraft]=useState<{rule:SimulationRule;input:RuleDraftInput}>();
  const [validation,setValidation]=useState<Awaited<ReturnType<typeof api.automations.previewAutomationDraft>>>();
  const [validationError,setValidationError]=useState("");
  const [validationBusy,setValidationBusy]=useState(false);
  const validationGeneration=useRef(0);
  const [draftId,setDraftId]=useState<string>(newId);
  const [draftVersion,setDraftVersion]=useState<bigint>();
  const [draftActions,setDraftActions]=useState<ReturnType<typeof actionGraphDraft>>(()=>initialQuoteReview?[quoteActionDraft(initialQuoteReview)]:[]);
  const [draftCursor,setDraftCursor]=useState("");
  const [draftSearch,setDraftSearch]=useState("");
  const [draftBaseState,setDraftBaseState]=useState(AutomationDraftBaseState.UNSPECIFIED);
  const [subject,setSubject]=useState(initialQuoteReview?tr("Настройка согласования предложения"):"");
  const [omitPrimaryTask,setOmitPrimaryTask]=useState(!!initialQuoteReview);
  const [processTextValue,setProcessTextValue]=useState("");
  const [processNumber,setProcessNumber]=useState("");
  const [actionSource,setActionSource]=useState<ActionSource>();
  const pinnedActionQuery=useQuery(useCallback(async(signal:AbortSignal)=>{
    if(!actionSource)return undefined;
    return (await api.automations.getAutomationRule(actionSource,{signal})).rule;
  },[actionSource]));
  const pinnedActionRule=pinnedActionQuery.data?.ruleId===actionSource?.ruleId&&pinnedActionQuery.data?.version===actionSource?.version?pinnedActionQuery.data:undefined;
  const pinnedActionKeys=new Set(pinnedActionRule?.draftActions.map(node=>node.key)??[]);
  const [taskPriority,setTaskPriority]=useState(TaskPriority.HIGH);
  const [assignee,setAssignee]=useState("");
  const [delay,setDelay]=useState("0");
  const [reminderDelay,setReminderDelay]=useState("0");
  const [executionWait,setExecutionWait]=useState("0");
  const [overdueGrace,setOverdueGrace]=useState("0");
  const [waitCalendar,setWaitCalendar]=useState<{id:string;version:bigint}>();
  const [calendarCursor,setCalendarCursor]=useState("");
  const [attemptLimit,setAttemptLimit]=useState("0");
  const [retryDelay,setRetryDelay]=useState("0");
  const [enabled,setEnabled]=useState(false);
  const [approvalMode,setApprovalMode]=useState(AutomationApprovalMode.UNSPECIFIED);
  const [joinAny,setJoinAny]=useState(false);
  const [delegateByRun,setDelegateByRun]=useState<Record<string,string>>({});
  const [recoveryReasons,setRecoveryReasons]=useState<Record<string,string>>({});
  const [firstApprover,setFirstApprover]=useState("");
  const [secondApprover,setSecondApprover]=useState("");
  const [approvalDelay,setApprovalDelay]=useState("0");
  const [approvalExpiry,setApprovalExpiry]=useState("86400");
  const [escalationSlot,setEscalationSlot]=useState("0");
  const [escalationApprover,setEscalationApprover]=useState("");
  const [escalationAfter,setEscalationAfter]=useState("3600");
  const [conditions,setConditions]=useState<GroupDraft[]>([]);
  const [trigger,setTrigger]=useState<AutomationTrigger>(initialScheduleAccountId?AutomationTrigger.SCHEDULE_DUE:AutomationTrigger.INTERACTION_CREATED);
  const [interactionId,setInteractionId]=useState(initialInteractionId);
  const [scheduleAccount,setScheduleAccount]=useState(initialScheduleAccountId);
  const targetAccount=trigger===AutomationTrigger.SCHEDULE_DUE||trigger===AutomationTrigger.IMPORT_FINISHED
    ?scheduleAccount.trim()
    :(conditions[0]?.predicates.find(predicate=>predicate.field===Field.ACCOUNT_ID&&predicate.operator===Op.EQUAL&&!predicate.negate&&predicate.value.trim()
      &&conditions.every(group=>group.predicates.some(item=>item.field===Field.ACCOUNT_ID&&item.operator===Op.EQUAL&&!item.negate&&item.value.trim()===predicate.value.trim())))?.value.trim()??"");
  const [scheduleStart,setScheduleStart]=useState("");
  const [scheduleInterval,setScheduleInterval]=useState("0");
  const [calendarFrequency,setCalendarFrequency]=useState(AutomationCalendarFrequency.UNSPECIFIED);
  const [calendarInterval,setCalendarInterval]=useState("1");
  const [calendarCount,setCalendarCount]=useState("12");
  const [scheduleTimezone,setScheduleTimezone]=useState("");
  const [scheduleLocalStart,setScheduleLocalStart]=useState("");
  const [runFilter,setRunFilter]=useState("");
  const [createdFrom,setCreatedFrom]=useState("");
  const [createdBefore,setCreatedBefore]=useState("");
  const fromMillis=createdFrom?Date.parse(createdFrom+"T00:00:00Z"):NaN;
  const beforeMillis=createdBefore?Date.parse(createdBefore+"T00:00:00Z"):NaN;
  const hasPeriod=!!(createdFrom||createdBefore);
  const validPeriod=!hasPeriod||(Number.isSafeInteger(fromMillis)&&Number.isSafeInteger(beforeMillis)&&fromMillis>=0&&beforeMillis>fromMillis);
  const includeSummary=!!runFilter||(hasPeriod&&validPeriod&&beforeMillis-fromMillis<=31*86_400_000);
  const [runStatus,setRunStatus]=useState(initialHistoryView==="pending"?AutomationRunStatus.PENDING:
    initialHistoryView==="cancelled"?AutomationRunStatus.CANCELLED:
    initialHistoryView==="committed"?AutomationRunStatus.COMMITTED:
    initialHistoryView==="no_action"?AutomationRunStatus.NO_ACTION:AutomationRunStatus.UNSPECIFIED);
  const [historyErrorsOnly,setHistoryErrorsOnly]=useState(initialHistoryView==="errors");
  const [unknownAdmissionsOnly,setUnknownAdmissionsOnly]=useState(initialHistoryView==="unknown_admissions");
  const [awaitingMyApproval,setAwaitingMyApproval]=useState(false);
  const [recoveryQueue,setRecoveryQueue]=useState<"all"|"reconcile"|"stopped">(
    initialHistoryView==="reconcile"||initialHistoryView==="stopped"?initialHistoryView:"all");
  const [lookupDraft,setLookupDraft]=useState("");
  const [lookupId,setLookupId]=useState("");
  const [runVersion,setRunVersion]=useState("");
  const validRunVersion=runVersion===""||(/^[1-9][0-9]{0,15}$/.test(runVersion)&&BigInt(runVersion)<=9_007_199_254_740_991n);
  const me=useQuery(useCallback(async(signal:AbortSignal)=>
    (await api.members.getMyMembership({}, {signal})).member,[]));
  const isAdmin=me.data?.active===true&&me.data.role===MemberRole.ADMIN;
  const members=useQuery(useCallback(allMembers,[]));
  const eligible=members.data?.filter(m=>m.active&&humanMember(m.email))??[];
  const approvers=eligible.filter(m=>m.role===MemberRole.ADMIN);
  const teams=useQuery(useCallback(allTeams,[]));
  const eligibleTeams=teams.data?.filter(team=>team.active&&team.memberEmails.some(email=>eligible.some(m=>m.email===email)))??[];
  const selectedTeam=assignee.startsWith("team:")?teams.data?.find(team=>team.teamId===assignee.slice(5)):undefined;
  const assigneeLabel=assignee.startsWith("team:")?tr("Команда")+": "+(selectedTeam?.name??assignee.slice(5)):assignee;
  const assigneeUnavailable=!!assignee&&!eligible.some(m=>m.email===assignee)&&!eligibleTeams.some(team=>"team:"+team.teamId===assignee);
  const calendars=useQuery(useCallback(async(signal:AbortSignal)=>
    api.supportSla.listBusinessCalendars({page:{pageSize:25,pageToken:calendarCursor}},{signal}),[calendarCursor]));
  const calendarOptions=calendars.data?.calendars.filter(calendar=>calendar.active)??[];
  const calendarKey=(id:string,version:bigint)=>JSON.stringify([id,version.toString()]);
  const selectedCalendar=waitCalendar?calendarKey(waitCalendar.id,waitCalendar.version):"";
  const rules=useQuery(useCallback(async(signal:AbortSignal)=>{
    if(initialRuleId){
      const result=await api.automations.getAutomationRule({ruleId:initialRuleId},{signal});
      return {rules:result.rule?[result.rule]:[],pageInfo:undefined};
    }
    return api.automations.listAutomationRules({page:{pageSize:25,pageToken:ruleCursor},search:ruleSearch,lifecycle:ruleLifecycle},{signal});
  },[initialRuleId,ruleCursor,ruleSearch,ruleLifecycle]));
  const drafts=useQuery(useCallback(async(signal:AbortSignal)=>
    isAdmin?api.automations.listAutomationDrafts({page:{pageSize:25,pageToken:draftCursor},search:draftSearch,baseState:draftBaseState},{signal}):undefined,
  [isAdmin,draftCursor,draftSearch,draftBaseState]));
  const draftMutation=useMutation({
    storageKey:"crm.automation.draft.pending.v1",
    lookup:async({resourceId,key},signal)=>
      (await api.automations.getAutomationDraft({ruleId:resourceId,receiptIdempotencyKey:key},{signal})).confirmedMutation,
    refresh:async()=>{if(draftCursor==="")await drafts.reload();else setDraftCursor("");}
  });
  const runs=useQuery(useCallback(async(signal:AbortSignal)=>{
    if(initialRun){
      const {ruleVersion,...source}=initialRun;
      const response=await api.automations.getAutomationRun({...source,expectedRuleVersion:ruleVersion},{signal});
      if(!response.run)throw Error("Исходный запуск не найден");
      return {runs:[response.run],pageInfo:undefined,summary:undefined};
    }
    return validRunVersion&&validPeriod?api.automations.listAutomationRuns({
      ruleId:runFilter,status:runStatus,withHistoryErrors:historyErrorsOnly,withUnknownAdmissions:unknownAdmissionsOnly,awaitingMyApproval,lookupId,includeSummary,
      needsReconciliation:recoveryQueue==="reconcile",stoppedFailuresOnly:recoveryQueue==="stopped",...(runFilter&&runVersion?{ruleVersion:BigInt(runVersion)}:{}),
      ...(hasPeriod?{createdFromUnixMillis:BigInt(fromMillis),createdBeforeUnixMillis:BigInt(beforeMillis)}:{}),
      page:{pageSize:25,pageToken:runCursor}
    },{signal}):undefined;
  },[runFilter,runCursor,runStatus,runVersion,validRunVersion,historyErrorsOnly,unknownAdmissionsOnly,awaitingMyApproval,lookupId,recoveryQueue,includeSummary,hasPeriod,validPeriod,fromMillis,beforeMillis,initialRun]));
  const ruleMutation=useMutation({
    storageKey:"crm.automation.rule.pending.v1",
    lookup:async({resourceId,key},signal)=>
      (await api.automations.getAutomationRule({
        ruleId:resourceId,receiptIdempotencyKey:key
      },{signal})).confirmedMutation,
    refresh:async()=>{
      if(ruleCursor==="")await rules.reload();
      else setRuleCursor("");
    }
  });
  const runMutation=useMutation({
    storageKey:"crm.automation.run.pending.v1",
    lookup:async({resourceId,key},signal)=>{
      const source=parseRunResource(resourceId);
      return (await api.automations.getAutomationRun({
        ...source,receiptIdempotencyKey:key
      },{signal})).confirmedMutation;
    },
    refresh:async(marker)=>{
      const {ruleId}=parseRunResource(marker.resourceId);
      if(runFilter===ruleId&&runCursor==="")await runs.reload();
      else {setRunFilter(ruleId);setLookupDraft("");setLookupId("");setRunVersion("");setRunStatus(AutomationRunStatus.UNSPECIFIED);setRecoveryQueue("all");setRunCursor("");}
    }
  });
  const cancelMutation=useMutation({
    storageKey:"crm.automation.cancel.pending.v1",
    lookup:async({resourceId,key},signal)=>{
      const source=parseRunResource(resourceId);
      return (await api.automations.getAutomationRun({
        ...source,receiptIdempotencyKey:key
      },{signal})).confirmedMutation;
    },
    refresh:async()=>{await runs.reload();}
  });
  const recoveryMutation=useMutation({
    storageKey:"crm.automation.action-recovery.pending.v1",
    readOnlyRecovery:true,
    lookup:async({resourceId,key},signal)=>{
      const source=parseRunResource(resourceId);
      return (await api.automations.getAutomationRun({
        ...source,receiptIdempotencyKey:key
      },{signal})).confirmedMutation;
    },
    refresh:async()=>{await runs.reload();}
  });
  const approvalMutation=useMutation({
    storageKey:"crm.automation.approval.pending.v1",
    readOnlyRecovery:true,
    lookup:async({resourceId,key},signal)=>{
      const source=parseRunResource(resourceId);
      return (await api.automations.getAutomationRun({
        ...source,receiptIdempotencyKey:key
      },{signal})).confirmedMutation;
    },
    refresh:async()=>{await runs.reload();}
  });
  const resetApproval=()=>{
    setApprovalMode(AutomationApprovalMode.UNSPECIFIED);setJoinAny(false);setFirstApprover("");
    setSecondApprover("");setApprovalDelay("0");setApprovalExpiry("86400");
    setEscalationSlot("0");setEscalationApprover("");setEscalationAfter("3600");
  };
  const reset=()=>{
    setProcessTextValue("");setProcessNumber("");
    setActionSource(undefined);setEditing(undefined);setDraftId(newId());setDraftVersion(undefined);setSubject("");setOmitPrimaryTask(false);setTaskPriority(TaskPriority.HIGH);setAssignee("");
    setDelay("0");setReminderDelay("0");setExecutionWait("0");setOverdueGrace("0");setWaitCalendar(undefined);setAttemptLimit("0");setRetryDelay("0");setEnabled(false);setTrigger(initialScheduleAccountId?AutomationTrigger.SCHEDULE_DUE:AutomationTrigger.INTERACTION_CREATED);
    setScheduleAccount(initialScheduleAccountId);setScheduleStart("");setScheduleInterval("0");setCalendarFrequency(AutomationCalendarFrequency.UNSPECIFIED);setCalendarInterval("1");setCalendarCount("12");setScheduleTimezone("");setScheduleLocalStart("");
    setConditions([]);setDraftActions([]);resetApproval();changedRule();
  };
  const beginEdit=(rule:AutomationRule,mode:"edit"|"clone"|"restore"="edit",current:AutomationRule=rule)=>{
    setDraftVersion(undefined);
    setProcessTextValue(rule.processMetadata?.textLabel===processTextLabel?rule.processMetadata?.textValue??"":"");
    setProcessNumber(rule.processMetadata?.numberLabel===processNumberLabel?rule.processMetadata?.numberValue?.toString()??"":"");
    setEditing(mode==="clone"?undefined:current);setDraftId(mode==="clone"?newId():current.ruleId);setSubject(rule.taskSubject);setOmitPrimaryTask(rule.omitPrimaryTask);setTaskPriority(rule.taskPriority||TaskPriority.HIGH);
    setActionSource(rule.actionSourceRuleId?{ruleId:rule.actionSourceRuleId,version:rule.actionSourceVersion}:undefined);
    setAssignee(rule.ownerTeamId?"team:"+rule.ownerTeamId:rule.assigneeEmail);setDelay(String(rule.dueAfterSeconds));setReminderDelay(String(rule.reminderAfterSeconds));
    setExecutionWait(String(rule.waitAfterSeconds));setOverdueGrace(String(rule.overdueGraceSeconds));
    setWaitCalendar(rule.waitCalendarId?{id:rule.waitCalendarId,version:rule.waitCalendarVersion}:undefined);
    setAttemptLimit(String(rule.retryAttemptLimit));setRetryDelay(String(rule.retryDelaySeconds));
    setEnabled(mode==="clone"?false:rule.enabled);setTrigger(rule.trigger);
    setScheduleAccount(rule.trigger===AutomationTrigger.IMPORT_FINISHED?rule.importAccountId:rule.scheduleAccountId);setScheduleStart(rule.scheduleStartMillis>0n?new Date(Number(rule.scheduleStartMillis)).toISOString():"");
    setScheduleInterval(String(rule.scheduleIntervalSeconds));
    setCalendarFrequency(rule.scheduleCalendarFrequency);
    setCalendarInterval(String(rule.scheduleCalendarInterval||1n));
    setCalendarCount(String(rule.scheduleCalendarCount||12n));
    setScheduleTimezone(rule.scheduleTimezone);setScheduleLocalStart(rule.scheduleLocalStart);
    setConditions(rule.conditions?.anyOf.map(groupDraft)??[]);
    setDraftActions(actionGraphDraft(rule));
    setApprovalMode(rule.approvalPolicy?.mode??AutomationApprovalMode.UNSPECIFIED);
    setJoinAny(rule.approvalPolicy?.joinAny??false);
    setFirstApprover(rule.approvalPolicy?.firstApprover??"");
    setSecondApprover(rule.approvalPolicy?.secondApprover??"");
    setApprovalDelay(String(rule.approvalPolicy?.delaySeconds??0n));
    setApprovalExpiry(String(rule.approvalPolicy?.expirySeconds??86400n));
    setEscalationSlot(String(rule.approvalPolicy?.escalationSlot??0n));
    setEscalationApprover(rule.approvalPolicy?.escalationApprover??"");
    setEscalationAfter(String(rule.approvalPolicy?.escalationAfterSeconds||3600n));
    changedRule();
  };
  function changedRule(){
    validationGeneration.current+=1;setValidation(undefined);setValidationError("");setValidationBusy(false);
    setPreviewDraft(undefined);ruleMutation.changed();draftMutation.changed();
  }
  const pending=draftMutation.busy||draftMutation.pending||ruleMutation.busy||ruleMutation.pending||runMutation.busy||runMutation.pending||
    cancelMutation.busy||cancelMutation.pending||approvalMutation.busy||approvalMutation.pending||
    recoveryMutation.busy||recoveryMutation.pending;
  const addDraftAction=()=>{
    if(pending||(actionSource&&!pinnedActionRule))return;
    const node=emptyActionDraft(omitPrimaryTask);
    if(pinnedActionRule)node.dependencies=[...(omitPrimaryTask?[]:["primary"]),...pinnedActionKeys].join(", ");
    setDraftActions(old=>old.length>=15?old:[...old,node]);
    changedRule();
  };
  const changeDraftLink=(key:string,index:number,connect:boolean)=>{
    if(pending||actionSource)return;
    setDraftActions(old=>old.map((node,i)=>{
      if(i!==index)return node;
      const dependencies=dependencyKeys(node.dependencies);
      if(connect&&(dependencies.includes(key)||key===node.key.trim()))return node;
      return {...node,dependencies:(connect?[...dependencies,key]:dependencies.filter(dependency=>dependency!==key)).join(", ")};
    }));
    changedRule();
  };
  const decide=(run:AutomationRun,decision:AutomationApprovalDecision,delegateEmail="",taskId=run.taskId)=>{
    void approvalMutation.runIntent(()=>prepareMutation(api.automations.decideAutomationApproval,{
      ruleId:run.ruleId,ruleVersion:run.ruleVersion,sourceId:run.sourceId,sourceType:run.sourceType,
      expectedTaskId:taskId,decision,delegateEmail,precondition:{idempotencyKey:approvalMutation.key}
    },runResource(run.ruleId,run.sourceType,run.sourceId,run.ruleVersion)),async()=>{await runs.reload();});
  };
  const recoverAction=(run:AutomationRun,taskId:string)=>{
    const reason=(recoveryReasons[taskId]??"").trim();
    if(!reason)return;
    void recoveryMutation.runIntent(()=>prepareMutation(api.automations.recoverAutomationAction,{
      ruleId:run.ruleId,sourceId:run.sourceId,sourceType:run.sourceType,expectedRuleVersion:run.ruleVersion,
      expectedTaskId:taskId,reason,precondition:{idempotencyKey:recoveryMutation.key}
    },runResource(run.ruleId,run.sourceType,run.sourceId,run.ruleVersion)),async()=>{
      setRecoveryReasons(old=>({...old,[taskId]:""}));
      await runs.reload();
    });
  };
  const executeRun=(ruleId:string,sourceId:string,version:bigint)=>
    runMutation.runIntent(()=>prepareMutation(api.automations.runInteractionAutomation,{
      ruleId,interactionId:sourceId,expectedRuleVersion:version,
      precondition:{idempotencyKey:runMutation.key}
    },runResource(ruleId,AutomationTrigger.INTERACTION_CREATED,sourceId,version)),async()=>{
      if(runFilter===ruleId&&runCursor==="")await runs.reload();
      else {setRunFilter(ruleId);setLookupDraft("");setLookupId("");setRunVersion("");setRunStatus(AutomationRunStatus.UNSPECIFIED);setRecoveryQueue("all");setRunCursor("");}
    });
  return <div lang={locale} style={{minWidth:0,overflowWrap:"anywhere"}}>
    <PageHeader title={tr("Автоматизация")}
      description={tr("Настройте, когда создавать задачу, кому её назначить и нужно ли согласование. Автоматические правила работают даже при закрытом CRM.")}/>
    <p>{tr("Автоматические правила проверяются каждые пять минут. Решения, попытки, отмены и результаты видны в истории запусков.")}</p>
    <QueryNotice query={me}/>
    {initialQuoteReview&&<section aria-label={tr("Настройка согласования предложения")}>
      <p>{initialQuoteReview.quoteId} · {tr("Редакция предложения")} {initialQuoteReview.quoteRevision.toString()} · v{initialQuoteReview.quoteVersion.toString()}</p>
      <p>{tr("Выбранная редакция заполнена из карточки. Укажите согласующих и время запуска, затем опубликуйте правило.")}</p>
      <a href={dealHref(initialQuoteReview.dealId,initialQuoteReview.quoteId)}>{tr("Вернуться к предложению")}</a>
    </section>}
    <section aria-label={tr("Правила автоматизации")}>
      <h2>{tr("Правила")}</h2>
      {initialRuleId&&<p>{tr("Текущая версия выбранного правила")}: {initialRuleId} · <a href="#automation">{tr("Все правила")}</a></p>}
      {!initialRuleId&&<>
        <SearchField label={tr("Поиск по ID или названию правила")} submitted={ruleSearch}
          searchLabel={tr("Найти")} resetLabel={tr("Сбросить поиск")} caseHint={tr("Поиск учитывает регистр букв.")}
          onSearch={value=>{setRuleSearch(value);setRuleCursor("");}}/>
        <SelectField label={tr("Состояние правила")} value={String(ruleLifecycle)}
          onChange={event=>{setRuleLifecycle(Number(event.target.value) as AutomationRuleLifecycle);setRuleCursor("");}}>
          <option value={AutomationRuleLifecycle.UNSPECIFIED}>{tr("Все правила")}</option>
          <option value={AutomationRuleLifecycle.ACTIVE}>{tr("Активные правила")}</option>
          <option value={AutomationRuleLifecycle.DISABLED}>{tr("Отключённые правила")}</option>
          <option value={AutomationRuleLifecycle.RETIRED}>{tr("Выведенные правила")}</option>
        </SelectField>
      </>}
      <QueryNotice query={rules}/>
      {rules.data?.rules.length===0&&<p>{tr("Правила не найдены")}</p>}
      {rules.data?.rules.map(rule=><section key={rule.ruleId} aria-label={tr("Правило")+" "+rule.ruleId}>
      <Card title={rule.taskSubject}>
        {rule.processMetadata&&<p>{tr("Поля процесса")}: {metadataDescription(rule)}</p>}
        <p>ID: {rule.ruleId} · {tr("Версия")}: {rule.version.toString()} ·
          {rule.retired?" "+tr("Выведено из эксплуатации"):rule.enabled?" "+tr("Активно"):" "+tr("Отключено")}</p>
        <p>{tr("Событие")}: {tr(triggerLabel(rule.trigger))} · {tr("Ответственный")}: {rule.ownerTeamId?tr("Команда")+": "+rule.ownerTeamId:rule.assigneeEmail} ·
          {tr(actionPriorityLabel(rule.taskPriority))} · {tr("Срок после начала создания задачи")}: {rule.dueAfterSeconds.toString()} сек.</p>
        {rule.trigger===AutomationTrigger.IMPORT_FINISHED&&<p>{tr("Клиент для задачи по импорту")}: {rule.importAccountId}</p>}
      {rule.trigger===AutomationTrigger.SCHEDULE_DUE&&<p>{scheduleDescription(rule,locale)}</p>}
        {rule.reminderAfterSeconds>0n&&<p>{tr("Напоминание")}: {rule.reminderAfterSeconds.toString()} {tr("сек.")}</p>}
        {rule.trigger===AutomationTrigger.TASK_OVERDUE&&<p>{tr("Порог просрочки (секунды после срока)")}: {rule.overdueGraceSeconds.toString()}</p>}
        {rule.waitAfterSeconds>0n&&<p>{tr("Ожидание до выполнения")}: {rule.waitAfterSeconds.toString()} сек.
          {rule.waitCalendarId?" · Рабочий календарь "+rule.waitCalendarId+" · Версия "+rule.waitCalendarVersion.toString():" · UTC"}</p>}
        {rule.conditions&&<p>{tr("Условия: {count} групп (ИЛИ), внутри каждой — И.",{count:String(rule.conditions.anyOf.length)})}</p>}
        {rule.approvalPolicy&&<p>{tr(approvalModeLabel(rule.approvalPolicy.mode))} ·
          {" "}{rule.approvalPolicy.firstApprover}{rule.approvalPolicy.secondApprover&&" / "+rule.approvalPolicy.secondApprover}
          {" · "}Ожидание {rule.approvalPolicy.delaySeconds.toString()} сек.;
          срок согласования {rule.approvalPolicy.expirySeconds.toString()} сек.</p>}
        {rule.approvalPolicy&&rule.approvalPolicy.escalationSlot>0n&&<p>{tr("Эскалация шага {step} через {seconds} сек.",{step:rule.approvalPolicy.escalationSlot.toString(),seconds:rule.approvalPolicy.escalationAfterSeconds.toString()})} → {rule.approvalPolicy.escalationApprover}</p>}
        {isAdmin&&<>
          {!rule.retired&&<Button variant="secondary" disabled={pending}
            onClick={()=>beginEdit(rule)}>{tr("Редактировать")}</Button>}{" "}
          <RuleProfileDownload rule={rule} locale={locale} pending={pending}/>{" "}
          <RuleLifecycle key={rule.ruleId+":"+rule.version.toString()} rule={rule} locale={locale} pending={pending||rules.busy}
            onPublish={retire=>void ruleMutation.runIntent(()=>prepareMutation(
              api.automations.putAutomationRule,lifecycleInput(rule,ruleMutation.key,retire),rule.ruleId
            ),async()=>{await rules.reload();await drafts.reload();await runs.reload();})}/>
          {rule.trigger===AutomationTrigger.INTERACTION_CREATED&&
            <Button disabled={pending||!rule.enabled||!interactionId.trim()}
              onClick={()=>void executeRun(rule.ruleId,interactionId.trim(),rule.version)}>
              {tr("Выполнить для взаимодействия")}
            </Button>}
        </>}
        <RuleRevisionComparison locale={locale} key={"revision:"+rule.ruleId+":"+rule.version.toString()} current={rule} canWrite={isAdmin} pending={pending}
          onRestore={revision=>beginEdit(revision,"restore",rule)} onClone={revision=>beginEdit(revision,"clone")}/>
        <RuleSimulation key={"simulation:"+rule.ruleId+":"+rule.version.toString()} rule={rule} interactionId={interactionId} locale={locale}/>
        <p><Button variant="secondary" disabled={runs.busy||!!initialRun} onClick={()=>{
          setRunFilter(rule.ruleId);setLookupDraft("");setLookupId("");setRunVersion("");setRunStatus(AutomationRunStatus.UNSPECIFIED);setRecoveryQueue("all");setRunCursor("");
        }}>{tr("История этого правила")}</Button></p>
      </Card></section>)}
      {!initialRuleId&&<Paging next={rules.data?.pageInfo?.nextPageToken??""} busy={rules.busy}
        onFirst={()=>setRuleCursor("")}
        onNext={()=>setRuleCursor(rules.data?.pageInfo?.nextPageToken??"")}/>} 
      {isAdmin&&<>
        <section aria-label={tr("Сохранённые черновики")}>
          <h3>{tr("Сохранённые черновики")}</h3>
          <SearchField label={tr("Поиск по ID или названию черновика")} submitted={draftSearch}
            searchLabel={tr("Найти черновик")} resetLabel={tr("Сбросить поиск черновика")} caseHint={tr("Поиск учитывает регистр букв.")}
            onSearch={value=>{setDraftSearch(value);setDraftCursor("");}}/>
          <SelectField label={tr("Состояние основы черновика")} value={String(draftBaseState)}
            onChange={event=>{setDraftBaseState(Number(event.target.value) as AutomationDraftBaseState);setDraftCursor("");}}>
            <option value={AutomationDraftBaseState.UNSPECIFIED}>{tr("Все черновики")}</option>
            <option value={AutomationDraftBaseState.CURRENT}>{tr("Основа не изменилась")}</option>
            <option value={AutomationDraftBaseState.STALE}>{tr("Основа изменилась")}</option>
            <option value={AutomationDraftBaseState.ARCHIVED}>{tr("Архивные черновики")}</option>
          </SelectField>
          <QueryNotice query={drafts}/>
          {!drafts.busy&&drafts.data?.drafts.length===0&&<p>{tr("Черновики не найдены")}</p>}
          {drafts.data?.drafts.map(draft=>{
            const candidate=draft.candidate;
            if(!candidate)return null;
            const stale=draft.baseVersion!==draft.currentPublishedVersion;
            return <section key={candidate.ruleId} aria-label={tr("Черновик правила")+" "+candidate.ruleId}>
            <Card title={tr("Черновик")+": "+candidate.taskSubject}>
              <p><code>{candidate.definitionDigest}</code></p>
              <p>{tr("Черновик")} {draft.draftVersion.toString()} · {tr("Основа")} {draft.baseVersion.toString()} · {draft.currentRetired?tr("Архив черновиков выведенного правила"):stale?tr("Основа изменилась"):tr("Основа не изменилась")} · {draft.savedBy}</p>
              <DraftHistory locale={locale} key={draft.draftVersion.toString()} latest={draft} pending={pending} onRestore={historical=>{
                beginEdit(historical,draft.currentPublishedVersion===0n?"clone":"edit",{...candidate,version:draft.currentPublishedVersion});
                setDraftId(candidate.ruleId);setDraftVersion(draft.draftVersion);setEnabled(historical.enabled);
              }}/>
              {!draft.currentRetired&&<>
              <Button variant="secondary" disabled={pending} onClick={()=>{
                beginEdit(candidate,draft.baseVersion===0n?"clone":"edit",{...candidate,version:draft.baseVersion});
                setDraftId(candidate.ruleId);setDraftVersion(draft.draftVersion);setEnabled(candidate.enabled);
              }}>{tr("Открыть черновик")}</Button>{" "}
              {stale&&<Button variant="secondary" disabled={pending} onClick={()=>{
                beginEdit(candidate,"edit",{...candidate,version:draft.currentPublishedVersion});
                setDraftVersion(draft.draftVersion);
              }}>{tr("Перенести на текущую версию")}</Button>}{" "}
              {candidate.draftActions.length>0&&<p>{tr("Публикация поддерживает до 16 задач с зависимостями для всех поддерживаемых событий. Для отдельного срока задайте положительный основной срок.")}</p>}
              <Button disabled={pending||stale} onClick={()=>void ruleMutation.runIntent(()=>prepareMutation(
                api.automations.publishAutomationDraft,{ruleId:candidate.ruleId,draftVersion:draft.draftVersion,
                  expectedDefinitionDigest:candidate.definitionDigest,
                  precondition:{idempotencyKey:ruleMutation.key,...(draft.baseVersion>0n?{expectedVersion:draft.baseVersion}:{})}},
                candidate.ruleId),async()=>{reset();await rules.reload();await drafts.reload();})}>
                {tr("Опубликовать сохранённый черновик")}
              </Button></>}
            </Card></section>;
          })}
          <Paging next={drafts.data?.pageInfo?.nextPageToken??""} busy={drafts.busy}
            onFirst={()=>setDraftCursor("")} onNext={()=>setDraftCursor(drafts.data?.pageInfo?.nextPageToken??"")}/>
        </section>
        <PortableRuleImport locale={locale} pending={pending} onSave={(candidate,base,draftVersion,digest)=>{
          void draftMutation.runIntent(()=>prepareMutation(api.automations.saveAutomationDraft,{
            candidate,baseVersion:base,expectedDefinitionDigest:digest,
            precondition:{idempotencyKey:newId(),...(draftVersion===undefined?{}:{expectedVersion:draftVersion})}
          },candidate.ruleId??""),async()=>{if(draftCursor==="")await drafts.reload();else setDraftCursor("");});
        }}/>
        <form aria-label={tr(editing?"Редактирование правила":"Новое правило")}
          onChange={changedRule} onSubmit={event=>{
          event.preventDefault();
          // Only guard conversion into the typed wire integers here.
          // Business ranges, relative deadlines and approval policy belong to Rust.
          const seconds=Number(delay),reminderSeconds=Number(reminderDelay),executionSeconds=Number(executionWait);
          const graceSeconds=trigger===AutomationTrigger.TASK_OVERDUE?Number(overdueGrace):0;
          const attempts=Number(attemptLimit),backoff=Number(retryDelay);
          const gated=approvalMode!==AutomationApprovalMode.UNSPECIFIED;
          const wait=Number(approvalDelay),expiry=Number(approvalExpiry);
          const escalate=gated&&escalationSlot!=="0";
          const escalationSeconds=Number(escalationAfter);
          if([seconds,reminderSeconds,executionSeconds,graceSeconds,attempts,backoff,
            ...(gated?[wait,expiry]:[]),...(escalate?[escalationSeconds]:[])].some(value=>!Number.isSafeInteger(value))){
            void ruleMutation.reportError(new Error(tr("Введите целые числа, допустимые для передачи на сервер.")));
            return;
          }
          const scheduled=trigger===AutomationTrigger.SCHEDULE_DUE;
          const importFinished=trigger===AutomationTrigger.IMPORT_FINISHED;
          const calendarSeries=calendarFrequency!==AutomationCalendarFrequency.UNSPECIFIED;
          const localSeries=calendarSeries&&scheduleTimezone.trim()!=="";
          const scheduleMillis=localSeries?0:Date.parse(scheduleStart),interval=calendarSeries?0:Number(scheduleInterval);
          const civilInterval=Number(calendarInterval),civilCount=Number(calendarCount);
          // UTC strings must be convertible to an instant; civil strings are
          // transmitted unchanged for the Rust calendar owner to interpret.
          if(scheduled&&(!localSeries&&(!scheduleStart.endsWith("Z")||!Number.isSafeInteger(scheduleMillis))||
            !Number.isSafeInteger(interval)||(calendarSeries&&![civilInterval,civilCount].every(Number.isSafeInteger)))){
            void ruleMutation.reportError(new Error(tr("Выберите клиента, укажите дату UTC с Z или местное время с секундами и допустимый интервал повторения.")));
            return;
          }
          if(conditions.some(group=>(!!group.taskDue&&!wireInteger(group.taskDue))||group.predicates.some(predicate=>
            !operandless(predicate.operator)&&integerField(predicate.field)&&!wireInteger(predicate.value)))||
            (processNumberLabel&&!wireInteger(processNumber))||
            draftActions.some(node=>![node.due||"0",node.reminder||"0",node.startAfter||"0",node.retry||"0",node.attempts||"0",
              ...(node.targetActionKey==="@existing-task"?[node.existingTaskVersion||"0"]:[]),
              ...(node.kind===AutomationActionKind.ADVANCE_STAGE?[node.advanceChecklistVersion||"0"]:[]),
              ...(node.kind===AutomationActionKind.ENROLL_CADENCE?[node.cadenceVersion||"0"]:[]),
              ...(node.kind===AutomationActionKind.CHANGE_CADENCE?[node.changeCadenceVersion||"0"]:[]),
              ...(node.kind===AutomationActionKind.CREATE_DOCUMENT?[node.documentTemplateRevision,node.documentSourceVersion]:[]),
              ...(isDocumentChange(node.kind)?[node.documentVersion]:[]),
              ...(node.kind===AutomationActionKind.QUEUE_PURPOSE_CONTACT?[node.contactAssigneeVersion]:[]),
              ...(node.kind===AutomationActionKind.PUBLISH_OUTBOUND?[node.publicationPartyVersion,node.publicationContract]:[]),
              ...(node.kind===AutomationActionKind.SEND_WEB_CHAT?[node.webChatThreadVersion,node.webChatSourceVersion,node.webChatGrantVersion,node.webChatMemberVersion,node.webChatTemplateVersion]:[]),
              ...(node.kind===AutomationActionKind.APPLY_PROJECT_TEMPLATE?[node.projectTemplateVersion]:[]),
              ...((node.kind===AutomationActionKind.APPROVE_QUOTE||node.kind===AutomationActionKind.CREATE_ORDER)?[node.quoteRevision,node.quoteVersion]:[]),
              ...(node.kind===AutomationActionKind.ESCALATE_SLA?[...(node.slaPolicyScope?[]:[node.slaCaseVersion,node.slaVersion]),node.slaPolicyVersion,node.slaCalendarVersion]:[]),
              ...(node.approval.mode!==AutomationApprovalMode.UNSPECIFIED?[node.approval.delay,node.approval.expiry,node.approval.escalationAfter,node.approval.escalationSlot]:[])
            ].every(wireInteger))){
            void ruleMutation.reportError(new Error(tr("Введите целые числа, допустимые для передачи на сервер.")));
            return;
          }
          const id=editing?.ruleId??draftId;
          const input:RuleDraftInput={
            ruleId:id,trigger,enabled,
            ...(workspace&&(processTextLabel||processNumberLabel)?{processMetadata:{
              workspaceVersion:workspace.version,textLabel:processTextLabel,textValue:processTextLabel?processTextValue.trim():"",
              numberLabel:processNumberLabel,...(processNumberLabel?{numberValue:BigInt(processNumber)}:{})
            }}:{}),
            taskSubject:subject.trim(),omitPrimaryTask,taskPriority,assigneeEmail:assignee.startsWith("team:")?"":assignee,ownerTeamId:assignee.startsWith("team:")?assignee.slice(5):"",
            ...(actionSource?{actionSourceRuleId:actionSource.ruleId,actionSourceVersion:actionSource.version}:{}),
            ...(scheduled?{scheduleAccountId:scheduleAccount.trim(),scheduleStartMillis:BigInt(scheduleMillis),scheduleIntervalSeconds:BigInt(interval),
              ...(calendarSeries?{scheduleCalendarFrequency:calendarFrequency,scheduleCalendarInterval:BigInt(civilInterval),scheduleCalendarCount:BigInt(civilCount),
                ...(localSeries?{scheduleTimezone:scheduleTimezone.trim(),scheduleLocalStart}:{})}:{})}:{}),
            ...(importFinished?{importAccountId:scheduleAccount.trim()}:{}),
            dueAfterSeconds:BigInt(seconds),reminderAfterSeconds:BigInt(reminderSeconds),waitAfterSeconds:BigInt(executionSeconds),overdueGraceSeconds:BigInt(graceSeconds),
            draftActions:draftActions.map(node=>({kind:node.kind,key:node.key.trim(),dependsOn:dependencyKeys(node.dependencies),subject:node.subject.trim(),targetActionKey:node.targetActionKey==="@existing-task"?"":node.targetActionKey,...(node.targetActionKey==="@existing-task"?{existingTask:{taskId:node.existingTaskId.trim(),version:BigInt(node.existingTaskVersion||"0")}}:{}),...(node.kind===AutomationActionKind.ADVANCE_STAGE?{advanceStage:{pipelineId:node.advancePipeline.trim(),stageId:node.advanceStage.trim(),...(node.advanceReason.trim()?{transitionReasonCode:node.advanceReason.trim()}:{}),exitChecklistCatalogVersion:BigInt(node.advanceChecklistVersion||"0"),completedExitItemIds:dependencyKeys(node.advanceChecklistItems)}}:{}),...(node.kind===AutomationActionKind.ENROLL_CADENCE?{enrollCadence:{cadenceId:node.cadenceId.trim(),cadenceVersion:BigInt(node.cadenceVersion||"0"),accountId:node.cadenceAccount.trim(),partyId:node.cadenceParty.trim(),contactPointId:node.cadenceContact.trim(),assigneeIdentity:node.cadenceAssignee.trim(),timezone:node.cadenceTimezone.trim(),...(node.cadenceRiskId.trim()?{riskPlaybook:{playbookId:node.cadenceRiskId.trim(),playbookVersion:BigInt(node.cadenceRiskVersion||"0")}}:{})}}:{}),...(node.kind===AutomationActionKind.SEND_WEB_CHAT?{sendWebChat:{accountId:scheduleAccount.trim(),partyId:node.webChatParty.trim(),contactPointId:node.webChatContact.trim(),threadId:node.webChatThread.trim(),threadVersion:BigInt(node.webChatThreadVersion||"0"),sourceVersion:BigInt(node.webChatSourceVersion||"0"),grantVersion:BigInt(node.webChatGrantVersion||"0"),employeeIdentity:node.webChatEmployee.trim(),membershipVersion:BigInt(node.webChatMemberVersion||"0"),templateId:node.webChatTemplate.trim(),templateVersion:BigInt(node.webChatTemplateVersion||"0")}}:{}),...(node.kind===AutomationActionKind.PUBLISH_OUTBOUND?{publishOutbound:{accountId:scheduleAccount.trim(),sourceId:node.publicationSource.trim(),partyId:node.publicationParty.trim(),externalIdSha256:node.publicationExternal.trim(),partyVersion:BigInt(node.publicationPartyVersion||"0"),envelopeSha256:node.publicationEnvelope.trim(),contractRevision:BigInt(node.publicationContract||"0")}}:{}),...(node.kind===AutomationActionKind.QUEUE_PURPOSE_CONTACT?{queuePurposeContact:{accountId:scheduleAccount.trim(),partyId:node.contactParty.trim(),contactPointId:node.contactPoint.trim(),purpose:node.contactPurpose.trim(),subject:node.contactSubject.trim(),assigneeIdentity:node.contactAssignee.trim(),assigneeVersion:BigInt(node.contactAssigneeVersion||"0")}}:{}),...(isDocumentChange(node.kind)?{changeDocument:{accountId:scheduleAccount.trim(),documentId:node.documentId.trim(),documentVersion:BigInt(node.documentVersion||"0"),originalReceiptKey:node.documentOriginalReceipt.trim(),reason:node.kind===AutomationActionKind.ISSUE_DOCUMENT?"":node.documentReason.trim()}}:{}),...(node.kind===AutomationActionKind.CREATE_DOCUMENT?{createDocument:{accountId:scheduleAccount.trim(),templateId:node.documentTemplate.trim(),templateRevision:BigInt(node.documentTemplateRevision||"0"),sourceId:node.documentSource.trim(),sourceVersion:BigInt(node.documentSourceVersion||"0")}}:{}),...(node.kind===AutomationActionKind.CHANGE_CADENCE?{changeCadence:{accountId:scheduleAccount.trim(),enrollmentId:node.changeCadenceId.trim(),enrollmentVersion:BigInt(node.changeCadenceVersion||"0"),command:node.changeCadenceCommand}}:{}),...(node.kind===AutomationActionKind.APPROVE_QUOTE?{approveQuote:{accountId:scheduleAccount.trim(),quoteId:node.quoteId.trim(),quoteRevision:BigInt(node.quoteRevision||"0"),quoteVersion:BigInt(node.quoteVersion||"0")}}:{}),...(node.kind===AutomationActionKind.CREATE_ORDER?{createOrder:{accountId:scheduleAccount.trim(),quoteId:node.quoteId.trim(),quoteRevision:BigInt(node.quoteRevision||"0"),quoteVersion:BigInt(node.quoteVersion||"0")}}:{}),...(node.kind===AutomationActionKind.APPLY_PROJECT_TEMPLATE?{applyProjectTemplate:{accountId:node.projectAccount.trim(),projectId:node.projectId.trim(),templateId:node.projectTemplate.trim(),templateVersion:BigInt(node.projectTemplateVersion||"0")}}:{}),...(node.kind===AutomationActionKind.ESCALATE_SLA?{escalateSla:{accountId:node.slaAccount.trim(),policyScope:node.slaPolicyScope,...(node.slaPolicyScope?{}:{caseId:node.slaCase.trim(),caseVersion:BigInt(node.slaCaseVersion||"0"),slaVersion:BigInt(node.slaVersion||"0")}),policyId:node.slaPolicy.trim(),policyVersion:BigInt(node.slaPolicyVersion||"0"),calendarId:node.slaCalendar.trim(),calendarVersion:BigInt(node.slaCalendarVersion||"0"),reason:node.slaReason.trim(),clock:node.slaClock,...(node.slaTarget==="priority"?{priority:node.slaPriority}:node.slaTarget==="queue"?{queueId:node.slaQueue.trim()}:{assigneeIdentity:node.slaAssignee.trim()})}}:{}),...(node.descriptionPatch===undefined?{}:{descriptionPatch:node.descriptionPatch}),clearDue:node.clearDue,priority:node.priority,dueAfterSeconds:BigInt(node.due||"0"),retryDelaySeconds:BigInt(node.retry||"0"),retryAttemptLimit:BigInt(node.attempts||"0"),
              ...(node.reminder===""?{}:{reminderAfterSeconds:BigInt(node.reminder)}),
              assigneeEmail:node.owner.startsWith("team:")?"":node.owner,ownerTeamId:node.owner.startsWith("team:")?node.owner.slice(5):"",waitForCompletion:node.waitForCompletion,completionJoinAny:node.completionJoinAny,startAfterSeconds:BigInt(node.startAfter||"0"),
              ...(node.approval.mode===AutomationApprovalMode.UNSPECIFIED?{}:{approvalPolicy:{
                mode:node.approval.mode,firstApprover:node.approval.first,secondApprover:node.approval.mode===AutomationApprovalMode.SINGLE?"":node.approval.second,
                delaySeconds:BigInt(node.approval.delay),expirySeconds:BigInt(node.approval.expiry),joinAny:node.approval.mode===AutomationApprovalMode.PARALLEL&&node.approval.joinAny,
                ...(node.approval.escalationSlot==="0"?{}:{escalationSlot:BigInt(node.approval.escalationSlot),escalationApprover:node.approval.escalationApprover,escalationAfterSeconds:BigInt(node.approval.escalationAfter)})
              }})})),
            retryAttemptLimit:BigInt(attempts),retryDelaySeconds:BigInt(backoff),
            ...(executionSeconds>0&&waitCalendar?{waitCalendarId:waitCalendar.id,waitCalendarVersion:waitCalendar.version}:{}),
            ...(conditions.length?{conditions:{anyOf:conditions.map(group=>({...(group.source?{source:group.source}:{}),...((group.taskSubject?.trim()||group.taskPriority||group.taskDue)?{taskAction:{subject:group.taskSubject?.trim()??"",priority:group.taskPriority??TaskPriority.UNSPECIFIED,dueAfterSeconds:BigInt(group.taskDue||"0")}}:{}),allOf:group.predicates.map(predicate=>({
              field:predicate.field,operator:predicate.operator,negate:predicate.negate,
              ...(operandless(predicate.operator)?{}:integerField(predicate.field)?
                {integerOperand:BigInt(predicate.value)}:{textOperand:predicate.value.trim()})
            }))}))}}:{}),
            ...(gated?{approvalPolicy:{mode:approvalMode,firstApprover,
              secondApprover:approvalMode===AutomationApprovalMode.SINGLE?"":secondApprover,
              delaySeconds:BigInt(wait),expirySeconds:BigInt(expiry),joinAny:approvalMode===AutomationApprovalMode.PARALLEL&&joinAny,
              ...(escalate?{escalationSlot:BigInt(escalationSlot),escalationApprover,escalationAfterSeconds:BigInt(escalationSeconds)}:{})}}:{}),
          };
          const intent=(event.nativeEvent as SubmitEvent).submitter?.closest("[data-automation-intent]")?.getAttribute("data-automation-intent");
          if(intent==="save-draft"){
            void draftMutation.runIntent(()=>prepareMutation(api.automations.saveAutomationDraft,{
              candidate:input,baseVersion:editing?.version??0n,
              precondition:{idempotencyKey:draftMutation.key,...(draftVersion===undefined?{}:{expectedVersion:draftVersion})}
            },id),async()=>{
              // The confirmed receipt is for this exact CAS revision, not a
              // potentially newer draft another administrator has saved meanwhile.
              setDraftVersion((draftVersion??0n)+1n);
              if(draftCursor==="")await drafts.reload();else setDraftCursor("");
            });
            return;
          }
          if(intent==="validate"){
            const generation=++validationGeneration.current;
            setValidationBusy(true);setValidation(undefined);setValidationError("");
            void api.automations.previewAutomationDraft({candidate:input,baseVersion:editing?.version??0n})
              .then(result=>{if(generation===validationGeneration.current)setValidation(result);})
              .catch(error=>{if(generation===validationGeneration.current)setValidationError(processReadError(error,locale));})
              .finally(()=>{if(generation===validationGeneration.current)setValidationBusy(false);});
            return;
          }
          if(intent==="simulate"){
            setPreviewDraft({rule:{ruleId:id,version:editing?.version??0n,trigger,scheduleStartMillis:scheduled?BigInt(scheduleMillis):0n,
              conditionLabels:conditions.map(group=>group.predicates.map(predicate=>conditionDescription(predicate.field,predicate.operator,predicate.value.trim(),predicate.negate,locale)))},input});
            return;
          }
          setPreviewDraft(undefined);
          void ruleMutation.runIntent(()=>prepareMutation(api.automations.putAutomationRule,{
            ...input,precondition:{idempotencyKey:ruleMutation.key,
              ...(editing?{expectedVersion:editing.version}:{})}
          },id),async()=>{
            reset();await drafts.reload();
            if(ruleCursor==="")await rules.reload();
            else setRuleCursor("");
          });
        }}>
          <h3>{tr(editing?"Изменить правило":"Создать правило")}</h3>
          <p>{tr("Выберите событие, название задачи и ответственного. При необходимости добавьте условия, ожидание и согласование. Отключение правила запрещает новые исполнения; история сохраняется.")}</p>
          <RuleFlow locale={locale} draft={{trigger,groups:conditions,wait:executionWait,
            approval:approvalMode,joinAny,firstApprover,secondApprover,subject,assigneeLabel,priority:taskPriority,reminder:reminderDelay,attempts:attemptLimit,enabled,omitPrimaryTask,actions:draftActions}}
            pending={pending} lockedActions={!!actionSource}
            onFocus={step=>document.getElementById("automation-edit-"+step)?.focus()}
            onAddAction={addDraftAction}
            onFocusAction={index=>document.getElementById("automation-edit-action-"+index)?.focus()}
            onConnect={(key,index)=>changeDraftLink(key,index,true)}
            onDisconnect={(key,index)=>changeDraftLink(key,index,false)}
            onMove={(from,to)=>{
              setConditions(old=>{
                if(from<0||to<0||from>=old.length||to>=old.length||from===to)return old;
                const next=[...old];
                const group=next[from];
                if(!group)return old;
                next.splice(from,1);next.splice(to,0,group);
                return next;
              });
              changedRule();
            }}
            onCopy={index=>{
              setConditions(old=>{
                const group=old[index];if(!group)return old;
                return [...old.slice(0,index+1),{...group,predicates:group.predicates.map(predicate=>({...predicate}))},...old.slice(index+1)];
              });
              changedRule();
            }}
            onRemove={index=>{
              setConditions(old=>old.length>1?old.filter((_,i)=>i!==index):old);
              changedRule();
            }}
            onAdd={step=>{
              if(step==="conditions")setConditions(old=>[...old,{predicates:[newPredicate()]}]);
              if(step==="wait"&&Number(executionWait)<=0)setExecutionWait("60");
              if(step==="approval"&&approvalMode===AutomationApprovalMode.UNSPECIFIED)setApprovalMode(AutomationApprovalMode.SINGLE);
              changedRule();
              document.getElementById("automation-edit-"+step)?.focus();
            }}/>
          <div id="automation-edit-source" tabIndex={-1}>
          <SelectField label={tr("Событие запуска")} value={String(trigger)}
            onChange={e=>{const next=Number(e.target.value) as AutomationTrigger;setTrigger(next);
              if(next!==AutomationTrigger.TASK_OVERDUE)setOverdueGrace("0");changedRule();}}>
            <option value={AutomationTrigger.INTERACTION_CREATED}>{tr("Взаимодействие создано (ручной запуск)")}</option>
            <option value={AutomationTrigger.SCHEDULE_DUE}>{tr("Расписание")}</option>
            <option value={AutomationTrigger.IMPORT_FINISHED}>{tr("Итог импорта данных")}</option>
            <option value={AutomationTrigger.DEAL_CREATED}>{tr("Сделка создана (автоматически)")}</option>
            <option value={AutomationTrigger.DEAL_CHANGED}>{tr("Сделка изменена (событие истории Sales)")}</option>
            <option value={AutomationTrigger.CASE_ASSIGNMENT_CHANGED}>{tr("Ответственный, команда или очередь обращения изменены (связанное обращение)")}</option>
            <option value={AutomationTrigger.HEALTH_THRESHOLD_CROSSED}>{tr("Изменилась категория здоровья клиента (балл пересёк границу категории)")}</option>
            <option value={AutomationTrigger.TASK_ASSIGNMENT_CHANGED}>{tr("Владелец задачи изменён (сотрудник или команда)")}</option>
            <option value={AutomationTrigger.TASK_OVERDUE}>{tr("Задача просрочена (автоматически)")}</option>
          </SelectField>
          {trigger===AutomationTrigger.TASK_OVERDUE&&<TextField label={tr("Порог просрочки (секунды после срока)")} type="number" value={overdueGrace} required
            onChange={event=>{setOverdueGrace(event.target.value);changedRule();}}/>}
          </div>
          {(processTextLabel||processNumberLabel)&&<fieldset style={{minInlineSize:0}}>
            <legend>{tr("Дополнительные поля процесса")}</legend>
            {processTextLabel&&<TextField label={processTextLabel} value={processTextValue} required
              onChange={event=>{setProcessTextValue(event.target.value);changedRule();}}/>}
            {processNumberLabel&&<>
              <TextField label={processNumberLabel} type="number" value={processNumber} required
                onChange={event=>{setProcessNumber(event.target.value);changedRule();}}/>
              <p>{processNumberMin} – {processNumberMax}</p>
            </>}
            {processTextLabel&&<p>{tr("Текст до {length} символов.",{length:String(processTextMaxLength)})}</p>}
          </fieldset>}
          <div id="automation-edit-task" tabIndex={-1}>
          {actionSource?<><p>{tr("Шаблон действия")}: {actionSource.ruleId} · v{actionSource.version.toString()}</p>
            <Button type="button" variant="secondary" disabled={pending} onClick={()=>{setActionSource(undefined);changedRule();}}>{tr("Отвязать шаблон")}</Button></>:
            <ImportActionTemplate key={editing?.ruleId??draftId} ruleId={editing?.ruleId??draftId} pending={pending} locale={locale} onImport={rule=>{
              setActionSource({ruleId:rule.ruleId,version:rule.version});setSubject(rule.taskSubject);setOmitPrimaryTask(rule.omitPrimaryTask);setTaskPriority(rule.taskPriority||TaskPriority.HIGH);
              setAssignee(rule.ownerTeamId?"team:"+rule.ownerTeamId:rule.assigneeEmail);setDelay(String(rule.dueAfterSeconds));setReminderDelay(String(rule.reminderAfterSeconds));
              setAttemptLimit(String(rule.retryAttemptLimit));setRetryDelay(String(rule.retryDelaySeconds));
              setDraftActions(actionGraphDraft(rule));changedRule();
            }}/>}
          <label><input type="checkbox" checked={!omitPrimaryTask} disabled={pending||!!actionSource} onChange={event=>{const omit=!event.target.checked;setOmitPrimaryTask(omit);if(omit)setDraftActions(old=>old.map(node=>({...node,dependencies:dependencyKeys(node.dependencies).filter(key=>key!=="primary").join(", ")})));changedRule();}}/> {tr("Создавать основную задачу")}</label>
          <TextField label={tr(omitPrimaryTask?"Название процесса":"Название новой задачи")} value={subject} required disabled={!!actionSource}
            onChange={e=>{setSubject(e.target.value);changedRule();}}/>
          <fieldset disabled={!!actionSource&&!pinnedActionRule}>
            <legend>{tr("Граф черновика")}</legend>
            {actionSource&&<><p>{tr("Действия шаблона неизменяемы. Новые действия выполняются после подтверждения всех действий шаблона.")}</p><QueryNotice query={pinnedActionQuery}/></>}
            <p>{tr("Публикация поддерживает до 16 задач с зависимостями для всех поддерживаемых событий. Для отдельного срока задайте положительный основной срок.")}</p>
            {draftActions.map((node,index)=>{
              const changeApproval=(patch:Partial<NodeApprovalDraft>)=>{setDraftActions(old=>old.map((n,i)=>i===index?{...n,approval:{...n.approval,...patch}}:n));changedRule();};
              return <fieldset key={index} id={"automation-edit-action-"+index} tabIndex={-1} disabled={!!actionSource&&pinnedActionKeys.has(node.key)}>
              <legend>{index+1}</legend>
              <SelectField label={tr("Операция владельца")} value={node.kind} disabled={pending}
                onChange={event=>{const kind=([AutomationActionKind.CREATE_TASK,AutomationActionKind.UPDATE_TASK,AutomationActionKind.SCHEDULE_REMINDER,AutomationActionKind.COMPLETE_TASK,AutomationActionKind.ADVANCE_STAGE,AutomationActionKind.ENROLL_CADENCE,AutomationActionKind.CHANGE_CADENCE,AutomationActionKind.CREATE_DOCUMENT,AutomationActionKind.QUEUE_PURPOSE_CONTACT,AutomationActionKind.PUBLISH_OUTBOUND,AutomationActionKind.SEND_WEB_CHAT,AutomationActionKind.ISSUE_DOCUMENT,AutomationActionKind.CANCEL_DOCUMENT_DRAFT,AutomationActionKind.VOID_DOCUMENT,AutomationActionKind.ESCALATE_SLA,AutomationActionKind.APPLY_PROJECT_TEMPLATE,AutomationActionKind.APPROVE_QUOTE,AutomationActionKind.CREATE_ORDER] as const).find(value=>String(value)===event.target.value);if(kind===undefined)return;setDraftActions(old=>old.map((n,i)=>i===index?{...n,kind,...(kind!==AutomationActionKind.CREATE_TASK?{dependencies:omitPrimaryTask?"":"primary",subject:"",priority:TaskPriority.UNSPECIFIED,due:"0",reminder:"",owner:"",waitForCompletion:false,completionJoinAny:false,descriptionPatch:undefined,clearDue:false,...((kind===AutomationActionKind.ADVANCE_STAGE||kind===AutomationActionKind.ENROLL_CADENCE||kind===AutomationActionKind.CHANGE_CADENCE||kind===AutomationActionKind.CREATE_DOCUMENT||kind===AutomationActionKind.QUEUE_PURPOSE_CONTACT||kind===AutomationActionKind.PUBLISH_OUTBOUND||kind===AutomationActionKind.SEND_WEB_CHAT||isDocumentChange(kind)||kind===AutomationActionKind.ESCALATE_SLA||kind===AutomationActionKind.APPLY_PROJECT_TEMPLATE||kind===AutomationActionKind.APPROVE_QUOTE||kind===AutomationActionKind.CREATE_ORDER)?{targetActionKey:"",existingTaskId:"",existingTaskVersion:""}:{})}:{targetActionKey:"",existingTaskId:"",existingTaskVersion:"",descriptionPatch:undefined,clearDue:false})}:n));changedRule();}}>
                <option value={AutomationActionKind.CREATE_TASK}>{tr("Создать задачу")}</option>
                <option value={AutomationActionKind.UPDATE_TASK}>{tr("Изменить задачу")}</option>
                <option value={AutomationActionKind.SCHEDULE_REMINDER}>{tr("Запланировать напоминание")}</option>
                <option value={AutomationActionKind.COMPLETE_TASK}>{tr("Завершить задачу")}</option>
                {(trigger===AutomationTrigger.DEAL_CREATED||trigger===AutomationTrigger.DEAL_CHANGED)&&<option value={AutomationActionKind.ADVANCE_STAGE}>{tr("Изменить этап сделки")}</option>}
                {trigger!==AutomationTrigger.INTERACTION_CREATED&&<option value={AutomationActionKind.ENROLL_CADENCE}>{tr("Включить в Cadence")}</option>}
                {trigger===AutomationTrigger.SCHEDULE_DUE&&<option value={AutomationActionKind.CHANGE_CADENCE}>{tr("Изменить участие в Cadence")}</option>}
                {trigger===AutomationTrigger.SCHEDULE_DUE&&<option value={AutomationActionKind.CREATE_DOCUMENT}>{tr("Создать черновик документа")}</option>}
                {trigger===AutomationTrigger.SCHEDULE_DUE&&<option value={AutomationActionKind.SEND_WEB_CHAT}>{tr("Отправка Web Chat через адаптер")}</option>}
                {trigger===AutomationTrigger.SCHEDULE_DUE&&<option value={AutomationActionKind.PUBLISH_OUTBOUND}>{tr("Публикация интеграционного события")}</option>}
                {trigger===AutomationTrigger.SCHEDULE_DUE&&<option value={AutomationActionKind.QUEUE_PURPOSE_CONTACT}>{tr("Подготовить согласованный контакт")}</option>}
                {trigger===AutomationTrigger.SCHEDULE_DUE&&<option value={AutomationActionKind.ISSUE_DOCUMENT}>{tr("Выпустить документ")}</option>}
                {trigger===AutomationTrigger.SCHEDULE_DUE&&<option value={AutomationActionKind.CANCEL_DOCUMENT_DRAFT}>{tr("Отменить черновик документа")}</option>}
                {trigger===AutomationTrigger.SCHEDULE_DUE&&<option value={AutomationActionKind.VOID_DOCUMENT}>{tr("Аннулировать документ")}</option>}
                {trigger===AutomationTrigger.SCHEDULE_DUE&&<option value={AutomationActionKind.APPROVE_QUOTE}>{tr("Согласовать коммерческое предложение")}</option>}
                {trigger===AutomationTrigger.SCHEDULE_DUE&&<option value={AutomationActionKind.CREATE_ORDER}>{tr("Создать заказ по принятому предложению")}</option>}
                {trigger===AutomationTrigger.SCHEDULE_DUE&&<option value={AutomationActionKind.APPLY_PROJECT_TEMPLATE}>{tr("Применить шаблон проекта")}</option>}
                {trigger===AutomationTrigger.SCHEDULE_DUE&&<option value={AutomationActionKind.ESCALATE_SLA}>{tr("Эскалировать SLA")}</option>}
              </SelectField>
              {node.kind===AutomationActionKind.ADVANCE_STAGE&&<>
                <p>{tr("Исходная сделка и её версия определяются событием Sales. Действуют обычные ограничения перехода.")}</p>
                <TextField label={tr("ID воронки")} value={node.advancePipeline} required disabled={pending} onChange={event=>{setDraftActions(old=>old.map((n,i)=>i===index?{...n,advancePipeline:event.target.value}:n));changedRule();}}/>
                <TextField label={tr("ID целевого этапа")} value={node.advanceStage} required disabled={pending} onChange={event=>{setDraftActions(old=>old.map((n,i)=>i===index?{...n,advanceStage:event.target.value}:n));changedRule();}}/>
                <TextField label={tr("Код причины перехода")} value={node.advanceReason} disabled={pending} onChange={event=>{setDraftActions(old=>old.map((n,i)=>i===index?{...n,advanceReason:event.target.value}:n));changedRule();}}/>
                <TextField label={tr("Версия каталога чек-листа (0 — без подтверждения)")} value={node.advanceChecklistVersion} disabled={pending} onChange={event=>{setDraftActions(old=>old.map((n,i)=>i===index?{...n,advanceChecklistVersion:event.target.value}:n));changedRule();}}/>
                <TextField label={tr("ID подтверждённых пунктов чек-листа (через запятую)")} value={node.advanceChecklistItems} disabled={pending} onChange={event=>{setDraftActions(old=>old.map((n,i)=>i===index?{...n,advanceChecklistItems:event.target.value}:n));changedRule();}}/>
              </>}
              {node.kind===AutomationActionKind.ENROLL_CADENCE&&<>
                <p>{tr("Согласие и права проверяются оригинальным Sales при исполнении. Клиент должен совпадать с источником правила.")}</p>
                <TextField label={tr("ID Cadence")} value={node.cadenceId} required disabled={pending} onChange={event=>{setDraftActions(old=>old.map((n,i)=>i===index?{...n,cadenceId:event.target.value}:n));changedRule();}}/>
                <TextField label={tr("Версия Cadence")} value={node.cadenceVersion} required disabled={pending} onChange={event=>{setDraftActions(old=>old.map((n,i)=>i===index?{...n,cadenceVersion:event.target.value}:n));changedRule();}}/>
                <TextField label={tr("ID клиента")} value={node.cadenceAccount} required disabled={pending} onChange={event=>{setDraftActions(old=>old.map((n,i)=>i===index?{...n,cadenceAccount:event.target.value}:n));changedRule();}}/>
                <TextField label={tr("ID участника")} value={node.cadenceParty} required disabled={pending} onChange={event=>{setDraftActions(old=>old.map((n,i)=>i===index?{...n,cadenceParty:event.target.value}:n));changedRule();}}/>
                <TextField label={tr("ID контактной точки")} value={node.cadenceContact} required disabled={pending} onChange={event=>{setDraftActions(old=>old.map((n,i)=>i===index?{...n,cadenceContact:event.target.value}:n));changedRule();}}/>
                <TextField label={tr("Ответственный за Cadence")} value={node.cadenceAssignee} required disabled={pending} onChange={event=>{setDraftActions(old=>old.map((n,i)=>i===index?{...n,cadenceAssignee:event.target.value}:n));changedRule();}}/>
                <TextField label={tr("Часовой пояс Cadence")} value={node.cadenceTimezone} required disabled={pending} onChange={event=>{setDraftActions(old=>old.map((n,i)=>i===index?{...n,cadenceTimezone:event.target.value}:n));changedRule();}}/>
                <TextField label={tr("RiskPlaybook для события здоровья")} value={node.cadenceRiskId} disabled={pending} onChange={event=>{setDraftActions(old=>old.map((n,i)=>i===index?{...n,cadenceRiskId:event.target.value}:n));changedRule();}}/>
                {node.cadenceRiskId&&<TextField label={tr("Версия RiskPlaybook")} value={node.cadenceRiskVersion} required disabled={pending} onChange={event=>{setDraftActions(old=>old.map((n,i)=>i===index?{...n,cadenceRiskVersion:event.target.value}:n));changedRule();}}/>}
              </>}
              {node.kind===AutomationActionKind.SEND_WEB_CHAT&&<>
                <p>{tr("Последнее действие однократного Workflow. Только подтверждённый личный контакт, действующее согласие и активная редакция шаблона без ручных шагов. Квитанция Workflow подтверждает постановку сообщения в очередь, не внешнюю доставку.")}</p>
                <TextField label={tr("ID участника")} value={node.webChatParty} required disabled={pending} onChange={event=>{setDraftActions(old=>old.map((n,i)=>i===index?{...n,webChatParty:event.target.value}:n));changedRule();}}/>
                <TextField label={tr("ID контактной точки")} value={node.webChatContact} required disabled={pending} onChange={event=>{setDraftActions(old=>old.map((n,i)=>i===index?{...n,webChatContact:event.target.value}:n));changedRule();}}/>
                <TextField label={tr("ID разговора Web Chat")} value={node.webChatThread} required disabled={pending} onChange={event=>{setDraftActions(old=>old.map((n,i)=>i===index?{...n,webChatThread:event.target.value}:n));changedRule();}}/>
                <TextField label={tr("Версия разговора")} value={node.webChatThreadVersion} required disabled={pending} onChange={event=>{setDraftActions(old=>old.map((n,i)=>i===index?{...n,webChatThreadVersion:event.target.value}:n));changedRule();}}/>
                <TextField label={tr("Версия источника Web Chat")} value={node.webChatSourceVersion} required disabled={pending} onChange={event=>{setDraftActions(old=>old.map((n,i)=>i===index?{...n,webChatSourceVersion:event.target.value}:n));changedRule();}}/>
                <TextField label={tr("Версия права ответа")} value={node.webChatGrantVersion} required disabled={pending} onChange={event=>{setDraftActions(old=>old.map((n,i)=>i===index?{...n,webChatGrantVersion:event.target.value}:n));changedRule();}}/>
                <TextField label={tr("Email ответственного")} value={node.webChatEmployee} required disabled={pending} onChange={event=>{setDraftActions(old=>old.map((n,i)=>i===index?{...n,webChatEmployee:event.target.value}:n));changedRule();}}/>
                <TextField label={tr("Версия полномочий ответственного")} value={node.webChatMemberVersion} required disabled={pending} onChange={event=>{setDraftActions(old=>old.map((n,i)=>i===index?{...n,webChatMemberVersion:event.target.value}:n));changedRule();}}/>
                <TextField label={tr("ID шаблона ответа")} value={node.webChatTemplate} required disabled={pending} onChange={event=>{setDraftActions(old=>old.map((n,i)=>i===index?{...n,webChatTemplate:event.target.value}:n));changedRule();}}/>
                <TextField label={tr("Версия шаблона ответа")} value={node.webChatTemplateVersion} required disabled={pending} onChange={event=>{setDraftActions(old=>old.map((n,i)=>i===index?{...n,webChatTemplateVersion:event.target.value}:n));changedRule();}}/>
              </>}
              {node.kind===AutomationActionKind.PUBLISH_OUTBOUND&&<>
                <p>{tr("Однократная публикация точной версии участника для зарегистрированного источника. Подтверждение публикации не означает получение внешним потребителем.")}</p>
                <TextField label={tr("ID источника интеграции")} value={node.publicationSource} required disabled={pending} onChange={event=>{setDraftActions(old=>old.map((n,i)=>i===index?{...n,publicationSource:event.target.value}:n));changedRule();}}/>
                <TextField label={tr("ID участника")} value={node.publicationParty} required disabled={pending} onChange={event=>{setDraftActions(old=>old.map((n,i)=>i===index?{...n,publicationParty:event.target.value}:n));changedRule();}}/>
                <TextField label={tr("SHA-256 внешнего идентификатора")} value={node.publicationExternal} required disabled={pending} onChange={event=>{setDraftActions(old=>old.map((n,i)=>i===index?{...n,publicationExternal:event.target.value}:n));changedRule();}}/>
                <TextField label={tr("Версия участника")} value={node.publicationPartyVersion} required disabled={pending} onChange={event=>{setDraftActions(old=>old.map((n,i)=>i===index?{...n,publicationPartyVersion:event.target.value}:n));changedRule();}}/>
                <TextField label={tr("SHA-256 конверта")} value={node.publicationEnvelope} required disabled={pending} onChange={event=>{setDraftActions(old=>old.map((n,i)=>i===index?{...n,publicationEnvelope:event.target.value}:n));changedRule();}}/>
                <TextField label={tr("Версия интеграционного контракта")} value={node.publicationContract} required disabled={pending} onChange={event=>{setDraftActions(old=>old.map((n,i)=>i===index?{...n,publicationContract:event.target.value}:n));changedRule();}}/>
              </>}
              {node.kind===AutomationActionKind.QUEUE_PURPOSE_CONTACT&&<>
                <p>{tr("Последнее действие однократного Workflow, после подтверждения остальных действий. Communications повторно проверяет согласие и права перед подготовкой задачи сотрудника. Внешнее сообщение не отправляется.")}</p>
                <TextField label={tr("ID контактного лица")} value={node.contactParty} required disabled={pending} onChange={event=>{setDraftActions(old=>old.map((n,i)=>i===index?{...n,contactParty:event.target.value}:n));changedRule();}}/>
                <TextField label={tr("ID контактной точки")} value={node.contactPoint} required disabled={pending} onChange={event=>{setDraftActions(old=>old.map((n,i)=>i===index?{...n,contactPoint:event.target.value}:n));changedRule();}}/>
                <TextField label={tr("Цель согласия")} value={node.contactPurpose} required disabled={pending} onChange={event=>{setDraftActions(old=>old.map((n,i)=>i===index?{...n,contactPurpose:event.target.value}:n));changedRule();}}/>
                <TextField label={tr("Тема подготовки контакта")} value={node.contactSubject} required disabled={pending} onChange={event=>{setDraftActions(old=>old.map((n,i)=>i===index?{...n,contactSubject:event.target.value}:n));changedRule();}}/>
                <TextField label={tr("Email ответственного")} value={node.contactAssignee} required disabled={pending} onChange={event=>{setDraftActions(old=>old.map((n,i)=>i===index?{...n,contactAssignee:event.target.value}:n));changedRule();}}/>
                <TextField label={tr("Версия полномочий ответственного")} value={node.contactAssigneeVersion} required disabled={pending} onChange={event=>{setDraftActions(old=>old.map((n,i)=>i===index?{...n,contactAssigneeVersion:event.target.value}:n));changedRule();}}/>
              </>}
              {isDocumentChange(node.kind)&&<>
                <p>{tr("Укажите оригинальную квитанцию владельца и точную текущую версию документа. Компенсация использует только допустимый переход оригинального владельца.")}</p>
                <TextField label={tr("ID документа")} value={node.documentId} required disabled={pending} onChange={event=>{setDraftActions(old=>old.map((n,i)=>i===index?{...n,documentId:event.target.value}:n));changedRule();}}/>
                <TextField label={tr("Версия документа")} value={node.documentVersion} required disabled={pending} onChange={event=>{setDraftActions(old=>old.map((n,i)=>i===index?{...n,documentVersion:event.target.value}:n));changedRule();}}/>
                <TextField label={tr("Ключ оригинальной квитанции")} value={node.documentOriginalReceipt} required disabled={pending} onChange={event=>{setDraftActions(old=>old.map((n,i)=>i===index?{...n,documentOriginalReceipt:event.target.value}:n));changedRule();}}/>
                {node.kind!==AutomationActionKind.ISSUE_DOCUMENT&&<TextField label={tr("Причина компенсации")} value={node.documentReason} required disabled={pending} onChange={event=>{setDraftActions(old=>old.map((n,i)=>i===index?{...n,documentReason:event.target.value}:n));changedRule();}}/>}
              </>}
              {node.kind===AutomationActionKind.CREATE_DOCUMENT&&<>
                <p>{tr("Однократное расписание без основной задачи. Документ создаётся в черновике по точной редакции шаблона и коммерческого источника.")}</p>
                <TextField label={tr("ID шаблона документа")} value={node.documentTemplate} required disabled={pending} onChange={event=>{setDraftActions(old=>old.map((n,i)=>i===index?{...n,documentTemplate:event.target.value}:n));changedRule();}}/>
                <TextField label={tr("Редакция шаблона документа")} value={node.documentTemplateRevision} required disabled={pending} onChange={event=>{setDraftActions(old=>old.map((n,i)=>i===index?{...n,documentTemplateRevision:event.target.value}:n));changedRule();}}/>
                <TextField label={tr("ID коммерческого источника")} value={node.documentSource} required disabled={pending} onChange={event=>{setDraftActions(old=>old.map((n,i)=>i===index?{...n,documentSource:event.target.value}:n));changedRule();}}/>
                <TextField label={tr("Версия коммерческого источника")} value={node.documentSourceVersion} required disabled={pending} onChange={event=>{setDraftActions(old=>old.map((n,i)=>i===index?{...n,documentSourceVersion:event.target.value}:n));changedRule();}}/>
              </>}
              {node.kind===AutomationActionKind.CHANGE_CADENCE&&<>
                <p>{tr("Однократное расписание без основной задачи. Укажите точную версию участия; одно изменение на участие в графе.")}</p>
                <TextField label={tr("ID участия Cadence")} value={node.changeCadenceId} required disabled={pending} onChange={event=>{setDraftActions(old=>old.map((n,i)=>i===index?{...n,changeCadenceId:event.target.value}:n));changedRule();}}/>
                <TextField label={tr("Версия участия Cadence")} value={node.changeCadenceVersion} required disabled={pending} onChange={event=>{setDraftActions(old=>old.map((n,i)=>i===index?{...n,changeCadenceVersion:event.target.value}:n));changedRule();}}/>
                <SelectField label={tr("Операция Cadence")} value={String(node.changeCadenceCommand)} disabled={pending} onChange={event=>{const command=[AutomationCadenceChangeCommand.PAUSE,AutomationCadenceChangeCommand.RESUME,AutomationCadenceChangeCommand.CANCEL].find(value=>String(value)===event.target.value);if(command===undefined)return;setDraftActions(old=>old.map((n,i)=>i===index?{...n,changeCadenceCommand:command}:n));changedRule();}}>
                  <option value={AutomationCadenceChangeCommand.PAUSE}>{tr("Приостановить")}</option><option value={AutomationCadenceChangeCommand.RESUME}>{tr("Продолжить")}</option><option value={AutomationCadenceChangeCommand.CANCEL}>{tr("Отменить")}</option>
                </SelectField>
              </>}
              {(node.kind===AutomationActionKind.APPROVE_QUOTE||node.kind===AutomationActionKind.CREATE_ORDER)&&<>
                <p>{tr(node.kind===AutomationActionKind.CREATE_ORDER?"Однократное расписание без основной задачи. Укажите принятую клиентом редакцию и версию подтверждения. Следующие действия ожидают исходную квитанцию Orders.":"Однократное расписание без основной задачи. Укажите точную отправленную редакцию предложения и согласующих действия. Следующие действия ожидают квитанцию Sales.")}</p>
                <TextField label={tr("ID предложения")} value={node.quoteId} required disabled={pending} onChange={event=>{setDraftActions(old=>old.map((n,i)=>i===index?{...n,quoteId:event.target.value}:n));changedRule();}}/>
                <TextField label={tr("Редакция предложения")} value={node.quoteRevision} required disabled={pending} onChange={event=>{setDraftActions(old=>old.map((n,i)=>i===index?{...n,quoteRevision:event.target.value}:n));changedRule();}}/>
                <TextField label={tr("Версия предложения")} value={node.quoteVersion} required disabled={pending} onChange={event=>{setDraftActions(old=>old.map((n,i)=>i===index?{...n,quoteVersion:event.target.value}:n));changedRule();}}/>
              </>}
              {node.kind===AutomationActionKind.APPLY_PROJECT_TEMPLATE&&<>
                <p>{tr("Версия проекта определяется для каждого периода. Точную редакцию шаблона применяет оригинальный Project.")}</p>
                <TextField label={tr("ID клиента проекта")} value={node.projectAccount} required disabled={pending} onChange={event=>{setDraftActions(old=>old.map((n,i)=>i===index?{...n,projectAccount:event.target.value}:n));changedRule();}}/>
                <TextField label={tr("ID проекта")} value={node.projectId} required disabled={pending} onChange={event=>{setDraftActions(old=>old.map((n,i)=>i===index?{...n,projectId:event.target.value}:n));changedRule();}}/>
                <TextField label={tr("ID шаблона проекта")} value={node.projectTemplate} required disabled={pending} onChange={event=>{setDraftActions(old=>old.map((n,i)=>i===index?{...n,projectTemplate:event.target.value}:n));changedRule();}}/>
                <TextField label={tr("Версия шаблона проекта")} value={node.projectTemplateVersion} required disabled={pending} onChange={event=>{setDraftActions(old=>old.map((n,i)=>i===index?{...n,projectTemplateVersion:event.target.value}:n));changedRule();}}/>
              </>}
              {node.kind===AutomationActionKind.ESCALATE_SLA&&<>
                <p>{tr("Исходные версии обращения, SLA, политики и календаря закрепляются. Просрочку определяет оригинальный Support.")}</p>
                <TextField label={tr("ID клиента SLA")} value={node.slaAccount} required disabled={pending} onChange={event=>{setDraftActions(old=>old.map((n,i)=>i===index?{...n,slaAccount:event.target.value}:n));changedRule();}}/>
                <SelectField label={tr("Область SLA")} value={node.slaPolicyScope?"policy":"case"} disabled={pending} onChange={event=>{setDraftActions(old=>old.map((n,i)=>i===index?{...n,slaPolicyScope:event.target.value==="policy"}:n));changedRule();}}>
                  <option value="case">{tr("Конкретное обращение")}</option>
                  <option value="policy">{tr("Просроченные обращения по политике")}</option>
                </SelectField>
                {node.slaPolicyScope?<p>{tr("Самостоятельное правило без основной задачи и дополнительных условий. За период выбирается следующее просроченное обращение.")}</p>:<>
                <TextField label={tr("ID обращения")} value={node.slaCase} required disabled={pending} onChange={event=>{setDraftActions(old=>old.map((n,i)=>i===index?{...n,slaCase:event.target.value}:n));changedRule();}}/>
                <TextField label={tr("Версия обращения")} value={node.slaCaseVersion} required disabled={pending} onChange={event=>{setDraftActions(old=>old.map((n,i)=>i===index?{...n,slaCaseVersion:event.target.value}:n));changedRule();}}/>
                <TextField label={tr("Версия SLA")} value={node.slaVersion} required disabled={pending} onChange={event=>{setDraftActions(old=>old.map((n,i)=>i===index?{...n,slaVersion:event.target.value}:n));changedRule();}}/>
                </>}
                <TextField label={tr("ID политики SLA")} value={node.slaPolicy} required disabled={pending} onChange={event=>{setDraftActions(old=>old.map((n,i)=>i===index?{...n,slaPolicy:event.target.value}:n));changedRule();}}/>
                <TextField label={tr("Версия политики SLA")} value={node.slaPolicyVersion} required disabled={pending} onChange={event=>{setDraftActions(old=>old.map((n,i)=>i===index?{...n,slaPolicyVersion:event.target.value}:n));changedRule();}}/>
                <TextField label={tr("ID календаря SLA")} value={node.slaCalendar} required disabled={pending} onChange={event=>{setDraftActions(old=>old.map((n,i)=>i===index?{...n,slaCalendar:event.target.value}:n));changedRule();}}/>
                <TextField label={tr("Версия календаря SLA")} value={node.slaCalendarVersion} required disabled={pending} onChange={event=>{setDraftActions(old=>old.map((n,i)=>i===index?{...n,slaCalendarVersion:event.target.value}:n));changedRule();}}/>
                <TextField label={tr("Причина эскалации")} value={node.slaReason} required disabled={pending} onChange={event=>{setDraftActions(old=>old.map((n,i)=>i===index?{...n,slaReason:event.target.value}:n));changedRule();}}/>
                <SelectField label={tr("Контролируемый срок SLA")} value={node.slaClock} disabled={pending} onChange={event=>{setDraftActions(old=>old.map((n,i)=>i===index?{...n,slaClock:Number(event.target.value) as AutomationSlaClock}:n));changedRule();}}>
                  <option value={AutomationSlaClock.FIRST_RESPONSE}>{tr("Первый ответ")}</option>
                  <option value={AutomationSlaClock.RESOLUTION}>{tr("Решение")}</option>
                </SelectField>
                <SelectField label={tr("Цель эскалации")} value={node.slaTarget} disabled={pending} onChange={event=>{setDraftActions(old=>old.map((n,i)=>i===index?{...n,slaTarget:event.target.value}:n));changedRule();}}>
                  <option value="priority">{tr("Приоритет")}</option><option value="queue">{tr("Очередь")}</option><option value="assignee">{tr("Ответственный")}</option>
                </SelectField>
                {node.slaTarget==="priority"?<SelectField label={tr("Новый приоритет SLA")} value={node.slaPriority} disabled={pending} onChange={event=>{setDraftActions(old=>old.map((n,i)=>i===index?{...n,slaPriority:Number(event.target.value) as CasePriority}:n));changedRule();}}>
                  <option value={CasePriority.NORMAL}>{tr("Обычный")}</option><option value={CasePriority.HIGH}>{tr("Высокий")}</option><option value={CasePriority.URGENT}>{tr("Срочный")}</option>
                </SelectField>:node.slaTarget==="queue"?<TextField label={tr("ID очереди назначения")} value={node.slaQueue} required disabled={pending} onChange={event=>{setDraftActions(old=>old.map((n,i)=>i===index?{...n,slaQueue:event.target.value}:n));changedRule();}}/>:<TextField label={tr("Ответственный обращения")} value={node.slaAssignee} required disabled={pending} onChange={event=>{setDraftActions(old=>old.map((n,i)=>i===index?{...n,slaAssignee:event.target.value}:n));changedRule();}}/>}
              </>}
              {node.kind!==AutomationActionKind.CREATE_TASK&&node.kind!==AutomationActionKind.ADVANCE_STAGE&&node.kind!==AutomationActionKind.ENROLL_CADENCE&&node.kind!==AutomationActionKind.CHANGE_CADENCE&&node.kind!==AutomationActionKind.CREATE_DOCUMENT&&node.kind!==AutomationActionKind.QUEUE_PURPOSE_CONTACT&&node.kind!==AutomationActionKind.PUBLISH_OUTBOUND&&node.kind!==AutomationActionKind.SEND_WEB_CHAT&&!isDocumentChange(node.kind)&&node.kind!==AutomationActionKind.ESCALATE_SLA&&node.kind!==AutomationActionKind.APPLY_PROJECT_TEMPLATE&&node.kind!==AutomationActionKind.APPROVE_QUOTE&&node.kind!==AutomationActionKind.CREATE_ORDER&&<>
                <p>{tr("Каждое изменение зависит от предыдущей версии задачи.")}</p>
                <SelectField label={tr("Целевая задача действия")} value={node.targetActionKey} disabled={pending}
                  onChange={event=>{const targetActionKey=event.target.value;setDraftActions(old=>old.map((n,i)=>i===index?{...n,targetActionKey,...(targetActionKey==="source-task"?{dependencies:[...(omitPrimaryTask?[]:["primary"]),...old.filter((other,j)=>j!==index&&other.key.trim()).map(other=>other.key.trim())].join(", ")}:{})}:n));changedRule();}}>
                  <option value="@existing-task">{tr("Существующая задача")}</option>
                  <option value="" disabled={omitPrimaryTask}>{tr(omitPrimaryTask?"Выберите задачу":"Основная задача")}</option>
                  {(trigger===AutomationTrigger.TASK_OVERDUE||trigger===AutomationTrigger.TASK_ASSIGNMENT_CHANGED)&&<option value="source-task">{tr("Исходная задача процесса")}</option>}
                  {draftActions.filter((candidate,i)=>i!==index&&candidate.kind===AutomationActionKind.CREATE_TASK&&candidate.key.trim()).map(candidate=><option key={candidate.key} value={candidate.key.trim()}>{candidate.subject||candidate.key}</option>)}
                </SelectField>
                {node.targetActionKey==="@existing-task"&&<ExistingTaskPicker key={targetAccount} accountId={targetAccount} taskId={node.existingTaskId}
                  version={node.existingTaskVersion} disabled={pending} locale={locale}
                  onSelect={(existingTaskId,observedVersion)=>{setDraftActions(old=>{
                    const pinned=old.find(n=>n.targetActionKey==="@existing-task"&&n.existingTaskId===existingTaskId&&n.existingTaskVersion);
                    const existingTaskVersion=pinned?.existingTaskVersion??observedVersion;
                    return old.map((n,i)=>i===index?{...n,existingTaskId,existingTaskVersion}:n);
                  });changedRule();}}
                  onRefresh={(existingTaskId,existingTaskVersion)=>{setDraftActions(old=>old.map(n=>n.targetActionKey==="@existing-task"&&n.existingTaskId===existingTaskId?{...n,existingTaskVersion}:n));changedRule();}}/>}
                {node.targetActionKey==="source-task"&&<p>{tr("Изменение исходной задачи выполняется после всех остальных действий.")}</p>}
              </>}
              <TextField label={tr("Ключ действия")} value={node.key} onChange={event=>{setDraftActions(old=>old.map((n,i)=>i===index?{...n,key:event.target.value}:n));changedRule();}}/>
              <TextField label={tr("Зависимости (ключи через запятую)")} value={node.dependencies} onChange={event=>{setDraftActions(old=>old.map((n,i)=>i===index?{...n,dependencies:event.target.value}:n));changedRule();}}/>
              <label><input type="checkbox" checked={node.waitForCompletion} disabled={pending||node.kind!==AutomationActionKind.CREATE_TASK}
                onChange={event=>{setDraftActions(old=>old.map((n,i)=>i===index?{...n,waitForCompletion:event.target.checked,completionJoinAny:event.target.checked&&n.completionJoinAny}:n));changedRule();}}/> {tr("Ждать завершения предыдущих задач")}</label>
              {node.waitForCompletion&&<>
                <label><input type="checkbox" checked={node.completionJoinAny} disabled={pending}
                  onChange={event=>{setDraftActions(old=>old.map((n,i)=>i===index?{...n,completionJoinAny:event.target.checked}:n));changedRule();}}/> {tr("Достаточно завершения любой предыдущей задачи")}</label>
                {node.completionJoinAny&&<p>{tr("Все предыдущие задачи должны быть созданы и подтверждены. Остальные задачи не отменяются.")}</p>}
              </>}
              <TextField label={tr("Начало действия (секунды от запуска)")} value={node.startAfter} onChange={event=>{setDraftActions(old=>old.map((n,i)=>i===index?{...n,startAfter:event.target.value}:n));changedRule();}}/>
              {(node.kind===AutomationActionKind.CREATE_TASK||node.kind===AutomationActionKind.UPDATE_TASK)&&<>
              <TextField label={tr(node.kind===AutomationActionKind.UPDATE_TASK?"Новое название (пусто — не изменять)":"Название пробной задачи")} value={node.subject} onChange={event=>{setDraftActions(old=>old.map((n,i)=>i===index?{...n,subject:event.target.value}:n));changedRule();}}/>
              <SelectField label={tr("Приоритет задачи ветви")} value={node.priority} disabled={pending} onChange={event=>{setDraftActions(old=>old.map((n,i)=>i===index?{...n,priority:Number(event.target.value) as TaskPriority}:n));changedRule();}}>
                <option value={TaskPriority.UNSPECIFIED}>{tr(node.kind===AutomationActionKind.UPDATE_TASK?"Не изменять":"Как в правиле")}</option>
                {[TaskPriority.LOW,TaskPriority.NORMAL,TaskPriority.HIGH,TaskPriority.URGENT].map(value=><option key={value} value={value}>{tr(actionPriorityLabel(value))}</option>)}
              </SelectField>
              <SelectField label={tr("Ответственный действия")} value={node.owner} disabled={pending}
                onChange={event=>{setDraftActions(old=>old.map((n,i)=>i===index?{...n,owner:event.target.value}:n));changedRule();}}>
                <option value="">{tr(node.kind===AutomationActionKind.UPDATE_TASK?"Не изменять":"Как в правиле")}</option>
                {eligible.map(member=><option key={member.email} value={member.email}>{member.email}</option>)}
                {eligibleTeams.map(team=><option key={team.teamId} value={"team:"+team.teamId}>{tr("Команда")}: {team.name}</option>)}
                {node.owner&&!eligible.some(member=>member.email===node.owner)&&!eligibleTeams.some(team=>"team:"+team.teamId===node.owner)&&<option value={node.owner}>{node.owner}</option>}
              </SelectField>
              {node.kind===AutomationActionKind.UPDATE_TASK&&<>
                <label><input type="checkbox" checked={node.descriptionPatch!==undefined} disabled={pending}
                  onChange={event=>{setDraftActions(old=>old.map((n,i)=>i===index?{...n,descriptionPatch:event.target.checked?"":undefined}:n));changedRule();}}/> {tr("Изменить описание")}</label>
                {node.descriptionPatch!==undefined&&<TextField label={tr("Новое описание (пусто — очистить)")} value={node.descriptionPatch} disabled={pending}
                  onChange={event=>{setDraftActions(old=>old.map((n,i)=>i===index?{...n,descriptionPatch:event.target.value}:n));changedRule();}}/>}
                <label><input type="checkbox" checked={node.clearDue} disabled={pending}
                  onChange={event=>{setDraftActions(old=>old.map((n,i)=>i===index?{...n,clearDue:event.target.checked,due:event.target.checked?"0":n.due}:n));changedRule();}}/> {tr("Очистить срок")}</label>
              </>}
              <TextField label={tr(node.kind===AutomationActionKind.UPDATE_TASK?"Новый срок (секунды от первого допуска; 0 — не изменять)":"Срок задачи ветви (секунды)")} value={node.due} disabled={pending||node.clearDue} onChange={event=>{setDraftActions(old=>old.map((n,i)=>i===index?{...n,due:event.target.value}:n));changedRule();}}/>
              </>}
              {(node.kind===AutomationActionKind.CREATE_TASK||node.kind===AutomationActionKind.SCHEDULE_REMINDER)&&<TextField label={tr(node.kind===AutomationActionKind.SCHEDULE_REMINDER?"Напоминание (секунды от первого допуска)":"Напоминание ветви (секунды; пусто — как в правиле, 0 — отключить)")} value={node.reminder} required={node.kind===AutomationActionKind.SCHEDULE_REMINDER} onChange={event=>{setDraftActions(old=>old.map((n,i)=>i===index?{...n,reminder:event.target.value}:n));changedRule();}}/>}
              <TextField label={tr("Задержка повтора ветви (0 — как в правиле)")} value={node.retry} onChange={event=>{setDraftActions(old=>old.map((n,i)=>i===index?{...n,retry:event.target.value}:n));changedRule();}}/>
              <TextField label={tr("Лимит попыток ветви (0 — как в правиле)")} value={node.attempts} onChange={event=>{setDraftActions(old=>old.map((n,i)=>i===index?{...n,attempts:event.target.value}:n));changedRule();}}/>
              <SelectField label={tr("Индивидуальное согласование действия")} value={node.approval.mode} onChange={event=>changeApproval({mode:Number(event.target.value) as AutomationApprovalMode})}>
                {[AutomationApprovalMode.UNSPECIFIED,AutomationApprovalMode.SINGLE,AutomationApprovalMode.SERIAL,AutomationApprovalMode.PARALLEL].map(mode=><option key={mode} value={mode}>{approvalModeLabel(mode)}</option>)}
              </SelectField>
              {node.approval.mode!==AutomationApprovalMode.UNSPECIFIED&&<>
                <SelectField label={tr("Первый согласующий действия")} value={node.approval.first} onChange={event=>changeApproval({first:event.target.value})}>
                  <option value="">—</option>{approvers.map(m=><option key={m.email} value={m.email}>{m.email}</option>)}
                  {node.approval.first&&!approvers.some(m=>m.email===node.approval.first)&&<option value={node.approval.first}>{node.approval.first}</option>}
                </SelectField>
                {node.approval.mode!==AutomationApprovalMode.SINGLE&&<SelectField label={tr("Второй согласующий действия")} value={node.approval.second} onChange={event=>changeApproval({second:event.target.value})}>
                  <option value="">—</option>{approvers.map(m=><option key={m.email} value={m.email}>{m.email}</option>)}
                  {node.approval.second&&!approvers.some(m=>m.email===node.approval.second)&&<option value={node.approval.second}>{node.approval.second}</option>}
                </SelectField>}
                {node.approval.mode===AutomationApprovalMode.PARALLEL&&<label><input type="checkbox" checked={node.approval.joinAny} onChange={event=>changeApproval({joinAny:event.target.checked})}/> {tr("Достаточно одного одобрения")}</label>}
                <TextField label={tr("Задержка согласования действия (сек.)")} type="number" value={node.approval.delay} onChange={event=>changeApproval({delay:event.target.value})}/>
                <TextField label={tr("Истечение согласования действия (сек.)")} type="number" value={node.approval.expiry} onChange={event=>changeApproval({expiry:event.target.value})}/>
                <SelectField label={tr("Эскалация согласования действия")} value={node.approval.escalationSlot} onChange={event=>changeApproval({escalationSlot:event.target.value})}>
                  <option value="0">—</option><option value="1">1</option>{node.approval.mode!==AutomationApprovalMode.SINGLE&&<option value="2">2</option>}
                </SelectField>
                {node.approval.escalationSlot!=="0"&&<>
                  <SelectField label={tr("Согласующий при эскалации")} value={node.approval.escalationApprover} onChange={event=>changeApproval({escalationApprover:event.target.value})}>
                    <option value="">—</option>{approvers.map(m=><option key={m.email} value={m.email}>{m.email}</option>)}
                    {node.approval.escalationApprover&&!approvers.some(m=>m.email===node.approval.escalationApprover)&&<option value={node.approval.escalationApprover}>{node.approval.escalationApprover}</option>}
                  </SelectField>
                  <TextField label={tr("Эскалация через (сек.)")} type="number" value={node.approval.escalationAfter} onChange={event=>changeApproval({escalationAfter:event.target.value})}/>
                </>}
              </>}
              <Button type="button" variant="secondary" disabled={pending} onClick={()=>{setDraftActions(old=>old.filter((_,i)=>i!==index));changedRule();}}>{tr("Удалить пробное действие")}</Button>
            </fieldset>})}
            <Button type="button" variant="secondary" disabled={pending||draftActions.length>=15||!!actionSource&&!pinnedActionRule} onClick={addDraftAction}>{tr("Добавить действие черновика")}</Button>
          </fieldset>
          <SelectField label={tr("Приоритет создаваемой задачи")} value={taskPriority} disabled={!!actionSource}
            onChange={e=>{setTaskPriority(Number(e.target.value) as TaskPriority);changedRule();}}>
            {[TaskPriority.LOW,TaskPriority.NORMAL,TaskPriority.HIGH,TaskPriority.URGENT].map(value=>
              <option key={value} value={value}>{tr(actionPriorityLabel(value))}</option>)}
          </SelectField>
          <SelectField label={tr("Назначить сотруднику или команде")} value={assignee} disabled={!!actionSource}
            onChange={e=>{setAssignee(e.target.value);changedRule();}}>
            <option value="">{tr("Выберите исполнителя")}</option>
            {eligible.map(m=><option key={m.email} value={m.email}>{m.email}</option>)}
            {eligibleTeams.map(team=><option key={team.teamId} value={"team:"+team.teamId}>{tr("Команда")}: {team.name}</option>)}
            {assigneeUnavailable&&<option value={assignee}>{assigneeLabel} ({tr("Недоступный исполнитель")})</option>}
          </SelectField>
          <QueryNotice query={members}/>
          <QueryNotice query={teams}/>
          <TextField label={tr("Срок после начала создания задачи (секунды; 0 — без срока)")}
            type="number" value={delay} required disabled={!!actionSource}
            onChange={e=>{setDelay(e.target.value);changedRule();}}/>
          <TextField label={tr("Напоминание после начала создания задачи (секунды; 0 — без напоминания)")}
            type="number" value={reminderDelay} required disabled={!!actionSource}
            onChange={e=>{setReminderDelay(e.target.value);changedRule();}}/>
          </div>
          {trigger===AutomationTrigger.TASK_OVERDUE&&<p>{tr("Одна задача на каждый эпизод просрочки. Перенос срока создаёт новый эпизод; редактирование правила само по себе не повторяет запуск. Завершённые задачи не запускают правило.")}</p>}
          {trigger===AutomationTrigger.IMPORT_FINISHED&&<>
            <AccountPicker label={tr("Клиент для задачи по импорту")} value={scheduleAccount} onSelect={id=>{setScheduleAccount(id);changedRule();}}/>
            <p>{tr("Один итог на импорт: завершён полностью, частично, все строки отклонены или отменён. Клиент — явно выбранное место назначения задачи, не каждый импортированный Party.")}</p>
          </>}
          {trigger===AutomationTrigger.SCHEDULE_DUE&&<>
            <p>{tr("Такты до первой публикации версии не запускаются; пропущенные в период действия версии догоняются по очереди даже после редактирования. Календарная серия сохраняет время суток выбранного часового пояса и исходный день месяца.")}</p>
            <AccountPicker label={tr("Клиент для расписания")} value={scheduleAccount}
              onSelect={id=>{setScheduleAccount(id);changedRule();}}/>
            {(calendarFrequency===AutomationCalendarFrequency.UNSPECIFIED||!scheduleTimezone.trim())&&
              <TextField label={tr("Первый срок UTC (ISO, с Z)")} value={scheduleStart} required
                onChange={event=>{setScheduleStart(event.target.value);changedRule();}}/>}
            <SelectField label={tr("Тип повторения")} value={String(calendarFrequency)}
              onChange={event=>{setCalendarFrequency(Number(event.target.value) as AutomationCalendarFrequency);changedRule();}}>
              <option value="0">{tr("Однократно или интервал секунд")}</option>
              <option value="1">{tr("Календарные дни")}</option>
              <option value="2">{tr("Календарные недели")}</option>
              <option value="3">{tr("Календарные месяцы")}</option>
            </SelectField>
            {calendarFrequency===AutomationCalendarFrequency.UNSPECIFIED?
              <TextField label={tr("Интервал повторения (секунды, 0 — однократно)")} type="number" value={scheduleInterval} required
                onChange={event=>{setScheduleInterval(event.target.value);changedRule();}}/>:<>
              <TextField label={tr("Часовой пояс расписания IANA (пусто — UTC)")} value={scheduleTimezone}
                onChange={event=>{setScheduleTimezone(event.target.value);changedRule();}}/>
              {scheduleTimezone.trim()&&<>
                <TextField label={tr("Первый местный срок (YYYY-MM-DDTHH:mm:ss)")} value={scheduleLocalStart} required
                  onChange={event=>{setScheduleLocalStart(event.target.value);changedRule();}}/>
                <p>{tr("Если местное время пропущено или повторяется при переходе часов, сервер отклоняет всю серию. Выберите однозначное время.")}</p>
              </>}
              <TextField label={tr("Календарный интервал")} type="number" value={calendarInterval} required
                onChange={event=>{setCalendarInterval(event.target.value);changedRule();}}/>
              <TextField label={tr("Количество дат")} type="number" value={calendarCount} required
                onChange={event=>{setCalendarCount(event.target.value);changedRule();}}/>
            </>}
          </>}
          <div id="automation-edit-wait" tabIndex={-1}>
          <TextField label={tr("Ожидание до выполнения (секунды, 0 — сразу)")}
            type="number" value={executionWait} required
            onChange={e=>{setExecutionWait(e.target.value);changedRule();}}/>
          {Number(executionWait)>0&&<>
            <SelectField label={tr("Рабочий календарь ожидания")} value={selectedCalendar}
              onChange={event=>{
                const selected=calendarOptions.find(calendar=>calendarKey(calendar.calendarId,calendar.version)===event.target.value);
                setWaitCalendar(selected?{id:selected.calendarId,version:selected.version}:undefined);
                changedRule();
              }}>
              <option value="">{tr("Обычные секунды (UTC)")}</option>
              {waitCalendar&&!calendarOptions.some(calendar=>calendarKey(calendar.calendarId,calendar.version)===selectedCalendar)&&
                <option value={selectedCalendar}>{tr("Закреплённая версия")}: {waitCalendar.id} · {waitCalendar.version.toString()}</option>}
              {calendarOptions.map(calendar=><option key={calendarKey(calendar.calendarId,calendar.version)}
                value={calendarKey(calendar.calendarId,calendar.version)}>{calendar.calendarId} · {calendar.timezone} · v{calendar.version.toString()}</option>)}
            </SelectField>
            <QueryNotice query={calendars}/>
            <Paging next={calendars.data?.pageInfo?.nextPageToken??""} busy={calendars.busy}
              onFirst={()=>setCalendarCursor("")}
              onNext={()=>setCalendarCursor(calendars.data?.pageInfo?.nextPageToken??"")}/>
          </>}
          </div>
          <div id="automation-edit-retry" tabIndex={-1}>
          <TextField label={tr("Число попыток (0 — стандартные 5)")} type="number" value={attemptLimit} required disabled={!!actionSource}
            onChange={e=>{setAttemptLimit(e.target.value);changedRule();}}/>
          <TextField label={tr("Начальная задержка повтора (секунды, 0 — стандартные 5)")} type="number" value={retryDelay} required disabled={!!actionSource}
            onChange={e=>{setRetryDelay(e.target.value);changedRule();}}/>
          </div>
          <fieldset id="automation-edit-conditions" tabIndex={-1} style={{minInlineSize:0}}>
            <legend>{tr("Условия выполнения")}</legend>
            <p>{tr("Группы объединяются через ИЛИ, условия внутри группы — через И. Неизвестный факт не разрешает действие.")}</p>
            <p>{tr("Лимит новой версии: 16 групп, 16 условий в группе и 64 всего. Сейчас: {groups} групп, {conditions} условий.",{groups:String(conditions.length),conditions:String(conditions.reduce((sum,group)=>sum+group.predicates.length,0))})}</p>
            {trigger===AutomationTrigger.HEALTH_THRESHOLD_CROSSED&&<p>{tr("Условия по числовому баллу проверяются только при изменении категории здоровья; изменение балла внутри одной категории не является событием.")}</p>}
            <ImportConditionGroup key={(editing?.ruleId??draftId)+":"+trigger} ruleId={editing?.ruleId??draftId} trigger={trigger} pending={pending} locale={locale}
              onImport={group=>{setConditions(old=>[...old,group]);changedRule();}}/>
            {conditions.map((group,groupIndex)=><fieldset key={groupIndex} style={{minInlineSize:0}}>
              <legend>{tr("Группа")} {groupIndex+1}</legend>
              <p>{tr("Выполняется действие первой совпавшей ветви; пустые параметры наследуются из правила.")}</p>
              <TextField label={tr("Название задачи ветви")} value={group.taskSubject??""}
                onChange={event=>{setConditions(old=>old.map((g,i)=>i===groupIndex?{...g,taskSubject:event.target.value}:g));changedRule();}}/>
              <SelectField label={tr("Приоритет задачи ветви")} value={group.taskPriority??TaskPriority.UNSPECIFIED}
                onChange={event=>{setConditions(old=>old.map((g,i)=>i===groupIndex?{...g,taskPriority:Number(event.target.value) as TaskPriority}:g));changedRule();}}>
                <option value={TaskPriority.UNSPECIFIED}>{tr("Как в правиле")}</option>
                {[TaskPriority.LOW,TaskPriority.NORMAL,TaskPriority.HIGH,TaskPriority.URGENT].map(value=>
                  <option key={value} value={value}>{tr(actionPriorityLabel(value))}</option>)}
              </SelectField>
              <TextField label={tr("Срок задачи ветви (секунды)")} value={group.taskDue??""}
                onChange={event=>{setConditions(old=>old.map((g,i)=>i===groupIndex?{...g,taskDue:event.target.value}:g));changedRule();}}/>
              {group.source?<><p>{tr("Закреплённый источник")}: {sourceLabel(group.source,locale)}</p>
                <ul>{group.predicates.map((predicate,index)=><li key={index}>{conditionDescription(predicate.field,predicate.operator,predicate.value,predicate.negate,locale)}</li>)}</ul>
                <Button type="button" variant="secondary" disabled={pending} onClick={()=>{
                  setConditions(old=>old.map((g,i)=>i===groupIndex?{predicates:g.predicates,...(g.taskSubject!==undefined?{taskSubject:g.taskSubject}:{}),...(g.taskPriority!==undefined?{taskPriority:g.taskPriority}:{}),...(g.taskDue!==undefined?{taskDue:g.taskDue}:{})}:g));changedRule();
                }}>{tr("Отвязать и редактировать")}</Button>
              </>:<>{group.predicates.map((predicate,predicateIndex)=>{
                const update=(patch:Partial<ConditionDraft>)=>{
                  setConditions(old=>old.map((g,i)=>i===groupIndex?{...g,predicates:g.predicates.map((p,j)=>j===predicateIndex?{...p,...patch}:p)}:g));
                  changedRule();
                };
                return <div key={predicateIndex}>
                  <SelectField label={tr("Факт")} value={String(predicate.field)} onChange={event=>{
                    const field=Number(event.target.value) as Field;
                    update({field,operator:field===Field.SOURCE_TASK_HAS_REMINDER?Op.IS_TRUE:Op.EQUAL,value:""});
                  }}>
                    <option value={Field.ACCOUNT_ID}>{tr("Клиент")}</option>
                    <option value={Field.DEAL_ID}>{tr("ID сделки")}</option>
                    <option value={Field.SOURCE_VERSION}>{tr("Версия источника")}</option>
                    {trigger===AutomationTrigger.DEAL_CHANGED&&<>
                      <option value={Field.DEAL_EVENT_ACTION}>{tr("Вид изменения (updated / moved / closed / reopened)")}</option>
                      <option value={Field.PREVIOUS_STAGE_ID}>{tr("Предыдущий этап")}</option>
                      <option value={Field.CURRENT_STAGE_ID}>{tr("Новый этап")}</option>
                      <option value={Field.PREVIOUS_STATUS}>{tr("Предыдущий статус (open / won / lost)")}</option>
                      <option value={Field.CURRENT_STATUS}>{tr("Новый статус (open / won / lost)")}</option>
                    </>}
                    {(trigger===AutomationTrigger.CASE_ASSIGNMENT_CHANGED||trigger===AutomationTrigger.TASK_ASSIGNMENT_CHANGED)&&<>
                      <option value={Field.PREVIOUS_ASSIGNEE_ID}>{tr("Предыдущий сотрудник (ID)")}</option>
                      <option value={Field.CURRENT_ASSIGNEE_ID}>{tr("Новый сотрудник (ID)")}</option>
                      <option value={Field.PREVIOUS_TEAM_ID}>{tr("Предыдущая команда (ID)")}</option>
                      <option value={Field.CURRENT_TEAM_ID}>{tr("Новая команда (ID)")}</option>
                    </>}
                    {trigger===AutomationTrigger.CASE_ASSIGNMENT_CHANGED&&<>
                      <option value={Field.PREVIOUS_QUEUE_ID}>{tr("Предыдущая очередь обращения")}</option>
                      <option value={Field.CURRENT_QUEUE_ID}>{tr("Новая очередь обращения")}</option>
                    </>}
                    {trigger===AutomationTrigger.INTERACTION_CREATED&&<>
                      <option value={Field.INTERACTION_KIND}>{tr("Тип взаимодействия")}</option>
                      <option value={Field.RELATED_DEAL_STATUS}>{tr("Текущий статус связанной сделки")}</option>
                      <option value={Field.TELEGRAM_DIRECTION}>{tr("Направление Telegram")}</option>
                    </>}
                    {trigger===AutomationTrigger.TASK_OVERDUE&&<>
                      <option value={Field.SOURCE_TASK_PRIORITY}>{tr("Приоритет исходной задачи")}</option>
                      <option value={Field.SOURCE_TASK_DESCRIPTION_LENGTH}>{tr("Длина описания исходной задачи (символы)")}</option>
                      <option value={Field.SOURCE_TASK_HAS_REMINDER}>{tr("Напоминание исходной задачи настроено")}</option>
                      <option value={Field.CURRENT_OWNER_KIND}>{tr("Текущий тип владельца")}</option>
                      <option value={Field.CURRENT_ASSIGNEE_ID}>{tr("Текущий сотрудник (ID)")}</option>
                      <option value={Field.CURRENT_TEAM_ID}>{tr("Текущая команда (ID)")}</option>
                    </>}
                    {trigger===AutomationTrigger.TASK_ASSIGNMENT_CHANGED&&<>
                      <option value={Field.PREVIOUS_OWNER_KIND}>{tr("Предыдущий тип владельца (actor / team)")}</option>
                      <option value={Field.CURRENT_OWNER_KIND}>{tr("Новый тип владельца (actor / team)")}</option>
                    </>}
                    {trigger===AutomationTrigger.SCHEDULE_DUE&&<>
                      <option value={Field.SCHEDULE_UTC_WEEKDAY}>{tr("День недели такта UTC (1 — пн, 7 — вс)")}</option>
                      <option value={Field.SCHEDULE_UTC_HOUR}>{tr("Час такта UTC (0–23)")}</option>
                      {calendarFrequency!==AutomationCalendarFrequency.UNSPECIFIED&&scheduleTimezone.trim()&&<>
                        <option value={Field.SCHEDULE_LOCAL_WEEKDAY}>{tr("Местный день недели такта (1 — пн, 7 — вс)")}</option>
                        <option value={Field.SCHEDULE_LOCAL_HOUR}>{tr("Местный час такта (0–23)")}</option>
                      </>}
                    </>}
                    {trigger===AutomationTrigger.IMPORT_FINISHED&&<>
                      <option value={Field.IMPORT_OUTCOME}>{tr("Итог (completed / partial / rejected / cancelled)")}</option>
                      <option value={Field.IMPORT_SUCCEEDED_ROWS}>{tr("Успешные строки")}</option>
                      <option value={Field.IMPORT_INVALID_ROWS}>{tr("Отклонённые строки")}</option>
                      <option value={Field.IMPORT_TOTAL_ROWS}>{tr("Всего строк")}</option>
                      <option value={Field.IMPORT_CHECKPOINT}>{tr("Обработано строк")}</option>
                      <option value={Field.IMPORT_UNPROCESSED_ROWS}>{tr("Не обработано строк")}</option>
                      <option value={Field.IMPORT_INVALID_RATE_BPS}>{tr("Доля отклонённых строк (10000 = 100%)")}</option>
                      <option value={Field.IMPORT_SUCCESS_RATE_BPS}>{tr("Доля успешных строк (10000 = 100%)")}</option>
                    </>}
                    {trigger===AutomationTrigger.HEALTH_THRESHOLD_CROSSED&&<>
                      <option value={Field.PREVIOUS_HEALTH_BAND}>{tr("Предыдущая категория (healthy / watch / at_risk)")}</option>
                      <option value={Field.CURRENT_HEALTH_BAND}>{tr("Новая категория (healthy / watch / at_risk)")}</option>
                      <option value={Field.PREVIOUS_HEALTH_SCORE}>{tr("Предыдущий балл (0–100)")}</option>
                      <option value={Field.CURRENT_HEALTH_SCORE}>{tr("Новый балл (0–100)")}</option>
                      <option value={Field.HEALTH_SCORE_DELTA}>{tr("Изменение балла (−100…100)")}</option>
                    </>}
                  </SelectField>
                  <SelectField label={tr("Сравнение")} value={String(predicate.operator)} onChange={event=>
                    update({operator:Number(event.target.value) as Op,value:""})}>
                    {conditionOperators(predicate.field).map(option=><option key={option.value} value={option.value}>{tr(option.label)}</option>)}
                  </SelectField>
                  {!operandless(predicate.operator)&&(predicate.field===Field.ACCOUNT_ID?
                    <AccountPicker label={tr("Клиент условия")} required={false} value={predicate.value} onSelect={id=>update({value:id})}/>:
                    predicate.field===Field.INTERACTION_KIND||predicate.field===Field.TELEGRAM_DIRECTION?
                    <><SelectField label={tr("Значение условия")} value={predicate.value} onChange={event=>update({value:event.target.value})}>
                      <option value="">{tr("Значение не задано")}</option>
                      {(predicate.field===Field.INTERACTION_KIND?
                        ([["call","Звонок"],["meeting","Встреча"],["note","Заметка"],["telegram","Telegram"]] as const):
                        ([["inbound","Входящее сообщение"],["outbound","Исходящее сообщение"]] as const)).map(([code,label])=>
                        <option key={code} value={code}>{tr(label)}</option>)}
                    </SelectField>
                    {predicate.field===Field.TELEGRAM_DIRECTION&&<p>{tr("Для взаимодействия без Telegram направление неизвестно.")}</p>}</>:
                    predicate.field===Field.RELATED_DEAL_STATUS?
                    <><SelectField label={tr("Значение условия")} value={predicate.value} onChange={event=>update({value:event.target.value})}>
                      <option value="">{tr("Значение не задано")}</option>
                      {([["open","Открыта"],["won","Выиграна"],["lost","Проиграна"]] as const).map(([code,label])=>
                        <option key={code} value={code}>{tr(label)}</option>)}
                    </SelectField>
                    <p>{tr("Статус берётся из связанной сделки при проверке или первом запуске. Без доступной сделки результат неизвестен.")}</p></>:
                    predicate.field===Field.SOURCE_TASK_PRIORITY?
                    <SelectField label={tr("Значение условия")} value={predicate.value} onChange={event=>update({value:event.target.value})}>
                      <option value="">{tr("Значение не задано")}</option>
                      {([["low",TaskPriority.LOW],["normal",TaskPriority.NORMAL],["high",TaskPriority.HIGH],["urgent",TaskPriority.URGENT]] as const).map(([code,priority])=>
                        <option key={code} value={code}>{tr(actionPriorityLabel(priority))}</option>)}
                    </SelectField>:
                    <TextField label={tr("Значение условия")} value={predicate.value}
                      onChange={event=>update({value:event.target.value})}/> )}
                  <label><input type="checkbox" checked={predicate.negate} onChange={event=>update({negate:event.target.checked})}/>{tr("НЕ")}</label>
                  <Button type="button" variant="secondary" onClick={()=>{
                    setConditions(old=>old.map((g,i)=>i===groupIndex?{...g,predicates:g.predicates.filter((_,j)=>j!==predicateIndex)}:g).filter(g=>g.predicates.length>0));
                    changedRule();
                  }}>{tr("Удалить условие")}</Button>
                </div>;
              })}
              <Button type="button" variant="secondary" onClick={()=>{
                setConditions(old=>old.map((g,i)=>i===groupIndex?{...g,predicates:[...g.predicates,newPredicate()]}:g));changedRule();
              }}>{tr("Добавить И")}</Button></>}
            </fieldset>)}
            <Button type="button" variant="secondary" onClick={()=>{
              setConditions(old=>[...old,{predicates:[newPredicate()]}]);changedRule();
            }}>{tr("Добавить группу ИЛИ")}</Button>
          </fieldset>
          <fieldset id="automation-edit-approval" tabIndex={-1} style={{minInlineSize:0}}>
            <legend>{tr("Согласование запуска")}</legend>
            <p>{tr("Срок задачи отсчитывается от первой попытки создания после ожидания и согласования. Повтор не переносит уже зафиксированный срок. Исполнение — ближайший Cron после одобрения и минимального ожидания, до истечения срока согласования.")}</p>
            <SelectField label={tr("Режим согласования")} value={String(approvalMode)}
              onChange={e=>{const next=Number(e.target.value) as AutomationApprovalMode;setApprovalMode(next);
                if(next===AutomationApprovalMode.SINGLE){setSecondApprover("");if(escalationSlot==="2")setEscalationSlot("0");}if(next!==AutomationApprovalMode.PARALLEL)setJoinAny(false);changedRule();}}>
              <option value={AutomationApprovalMode.UNSPECIFIED}>{tr("Без согласования")}</option>
              <option value={AutomationApprovalMode.SINGLE}>{tr("Один согласующий")}</option>
              <option value={AutomationApprovalMode.SERIAL}>{tr("Последовательно, два согласующих")}</option>
              <option value={AutomationApprovalMode.PARALLEL}>{tr("Параллельно, два согласующих")}</option>
            </SelectField>
            {approvalMode!==AutomationApprovalMode.UNSPECIFIED&&<>
              <SelectField label={tr("Первый согласующий")} value={firstApprover}
                onChange={e=>{setFirstApprover(e.target.value);changedRule();}}>
                <option value="">{tr("Выберите администратора")}</option>
                {approvers.map(m=><option key={m.email} value={m.email}>{m.email}</option>)}
              </SelectField>
              {approvalMode!==AutomationApprovalMode.SINGLE&&
                <SelectField label={tr("Второй согласующий")} value={secondApprover}
                  onChange={e=>{setSecondApprover(e.target.value);changedRule();}}>
                  <option value="">{tr("Выберите администратора")}</option>
                  {approvers.filter(m=>m.email!==firstApprover).map(m=><option key={m.email} value={m.email}>{m.email}</option>)}
                </SelectField>}
              {approvalMode===AutomationApprovalMode.PARALLEL&&<label><input type="checkbox" checked={joinAny}
                onChange={event=>{setJoinAny(event.target.checked);changedRule();}}/>{tr("Достаточно одного одобрения (ANY)")}</label>}
              <TextField label={tr("Минимальное ожидание от запуска (секунды)")} type="number" value={approvalDelay}
                onChange={e=>{setApprovalDelay(e.target.value);changedRule();}}/>
              <TextField label={tr("Истечение от запуска (секунды)")} type="number" value={approvalExpiry}
                onChange={e=>{setApprovalExpiry(e.target.value);changedRule();}}/>
              <SelectField label={tr("Эскалация ожидающего согласования")} value={escalationSlot}
                onChange={e=>{setEscalationSlot(e.target.value);changedRule();}}>
                <option value="0">{tr("Нет")}</option><option value="1">{tr("Первый согласующий")}</option>
                {approvalMode!==AutomationApprovalMode.SINGLE&&<option value="2">{tr("Второй согласующий")}</option>}
              </SelectField>
              {escalationSlot!=="0"&&<>
                <p>{tr("Если выбранный сотрудник не принял решение, оно будет передано резервному согласующему после указанного срока. Срок истечения не продлевается; одобрение по-прежнему необходимо.")}</p>
                <SelectField label={tr("Резервный согласующий")} value={escalationApprover}
                  onChange={e=>{setEscalationApprover(e.target.value);changedRule();}}>
                  <option value="">{tr("Выберите администратора")}</option>
                  {approvers.filter(m=>![firstApprover,secondApprover].includes(m.email))
                    .map(m=><option key={m.email} value={m.email}>{m.email}</option>)}
                </SelectField>
                <TextField label={tr("Эскалация от запуска (секунды)")} type="number" value={escalationAfter}
                  onChange={e=>{setEscalationAfter(e.target.value);changedRule();}}/>
              </>}
            </>}
          </fieldset>
          <p><label><input type="checkbox" checked={enabled} onChange={e=>{
            setEnabled(e.target.checked);changedRule();
          }}/>{tr("Активировать правило")}</label></p>
          <Button type="submit" disabled={pending||!subject.trim()||!assignee}>
            {tr(editing?"Сохранить новую версию":"Опубликовать правило")}
          </Button>{" "}
          <span data-automation-intent="save-draft"><Button type="submit" variant="secondary" disabled={pending||!subject.trim()||!assignee}>{tr("Сохранить черновик")}</Button></span>{" "}
          <span data-automation-intent="validate"><Button type="submit" variant="secondary" disabled={pending||validationBusy||!subject.trim()||!assignee}>{tr("Проверить структуру и зависимости")}</Button></span>{" "}
          <span data-automation-intent="simulate"><Button type="submit" variant="secondary" disabled={pending||!subject.trim()||!assignee}>{tr("Подготовить тест черновика")}</Button></span>{" "}
          {editing&&<Button type="button" variant="secondary" disabled={pending}
            onClick={reset}>{tr("Отмена")}</Button>}
          {validationError&&<p role="alert">{validationError}</p>}
          {validation?.candidate&&<section aria-label={tr("Результат проверки структуры")} role="status">
            <p>{tr("Проверено без записи: версия {n}.",{n:validation.candidate.version.toString()})}</p>
            <p><code>{validation.candidate.definitionDigest}</code></p>
            <p>{tr(validation.candidate.enabled?"Проверены зависимости активного правила.":"Правило будет отключено; права исполнителя и согласующих повторно проверяются при активации.")}</p>
            <p>{validation.candidate.omitPrimaryTask?tr("Процесс без создания основной задачи"):tr("Действие: создать задачу")} · {validation.candidate.taskSubject}{!validation.candidate.omitPrimaryTask&&" · "+(validation.candidate.ownerTeamId?tr("Команда")+": "+validation.candidate.ownerTeamId:validation.candidate.assigneeEmail)}</p>
            <p>{tr("Групп условий: {count} · Ожидание: {seconds} сек.",{count:String(validation.candidate.conditions?.anyOf.length??0),seconds:validation.candidate.waitAfterSeconds.toString()})}</p>
            <DefinitionDependencies rule={validation.candidate} locale={locale}/>
            {validation.current&&<RevisionDifferences previous={validation.current} current={validation.candidate} locale={locale} matchLabel="Настройки совпадают."/>}
            <p>{tr("Публикация повторно проверит исходную версию и зависимости. Тест события выполняется отдельно.")}</p>
          </section>}
        </form>
        {previewDraft&&<RuleSimulation key={previewDraft.rule.ruleId+":"+previewDraft.rule.version.toString()}
          rule={previewDraft.rule} draft={previewDraft.input} interactionId={interactionId} locale={locale}/>}
      </>}
      <MutationNotice state={draftMutation}/>
      <MutationNotice state={ruleMutation}/>
    </section>
    {isAdmin&&<section aria-label={tr("Ручное исполнение")}>
      <h2>{tr("Взаимодействие — источник")}</h2>
      <TextField label={tr("ID существующего взаимодействия")} value={interactionId}
        onChange={e=>{setInteractionId(e.target.value);runMutation.changed();}}/>
      <p>{tr("Выберите активное правило и запустите его. Повторный запуск не создаёт новую задачу: сервер использует идентичный Task receipt и зафиксированный источник события.")}</p>
      <MutationNotice state={runMutation}/>
    </section>}
    <section aria-label={tr("История автоматизации")}>
      <h2>{tr("Запуски")}</h2>
      {initialRun&&<p>{tr("Открыт точный исходный запуск.")} <a href="#automation">{tr("Все запуски")}</a></p>}
      {!initialRun&&<>
      <form aria-label={tr("Поиск запуска")} onSubmit={event=>{
        event.preventDefault();setLookupId(lookupDraft.trim());setRunCursor("");
      }}>
        <TextField label={tr("ID записи, события, задачи или запроса")} value={lookupDraft}
          onChange={event=>setLookupDraft(event.target.value)}/>
        <Button type="submit" variant="secondary" disabled={lookupDraft.trim().length>200}>{tr("Найти запуск")}</Button>{" "}
        <Button type="button" variant="secondary" onClick={()=>{setLookupDraft("");setLookupId("");setRunCursor("");}}>{tr("Сбросить поиск запуска")}</Button>
      </form>
      {lookupId&&<p>{tr("Поиск по точному ID:")} {lookupId}</p>}
      {runFilter&&<p>{tr("Фильтр по правилу:")} {runFilter}{" "}
        <Button variant="secondary" onClick={()=>{setRunFilter("");setRunVersion("");setRunCursor("");}}>{tr("Сбросить")}</Button></p>}
      <TextField label={tr("Дата создания с (UTC)")} type="date" value={createdFrom} onChange={event=>{setCreatedFrom(event.target.value);setRunCursor("");}}/>
      <TextField label={tr("Дата создания до, не включая (UTC)")} type="date" value={createdBefore} onChange={event=>{setCreatedBefore(event.target.value);setRunCursor("");}}/>
      {!validPeriod&&<p role="alert">{tr("Выберите обе даты в правильном порядке.")}</p>}
      {!runFilter&&!includeSummary&&<p>{tr("Для сводки по всем правилам выберите период до 31 дня.")}</p>}
      <SelectField label={tr("Статус запуска")} value={String(runStatus)} onChange={event=>{
        setRunStatus(Number(event.target.value) as AutomationRunStatus);setRunCursor("");
      }}>
        <option value={AutomationRunStatus.UNSPECIFIED}>{tr("Все запуски")}</option>
        <option value={AutomationRunStatus.PENDING}>{tr("Незавершённые")}</option>
        <option value={AutomationRunStatus.COMMITTED}>{tr("Подтверждённые")}</option>
        <option value={AutomationRunStatus.CANCELLED}>{tr("Отменённые")}</option>
        <option value={AutomationRunStatus.NO_ACTION}>{tr("Без действия")}</option>
      </SelectField>
      <label><input type="checkbox" checked={historyErrorsOnly} onChange={event=>{
        setHistoryErrorsOnly(event.target.checked);setRunCursor("");
      }}/> {tr("Только с ошибками в истории")}</label>
      <label><input type="checkbox" checked={unknownAdmissionsOnly} onChange={event=>{
        setUnknownAdmissionsOnly(event.target.checked);setRunCursor("");
      }}/> {tr("Только с неизвестными исходами допусков")}</label>
      {isAdmin&&humanMember(me.data?.email??"")&&<label><input type="checkbox" checked={awaitingMyApproval} onChange={event=>{
        setAwaitingMyApproval(event.target.checked);setRunStatus(AutomationRunStatus.UNSPECIFIED);setHistoryErrorsOnly(false);
        setUnknownAdmissionsOnly(false);setRecoveryQueue("all");setRunCursor("");
      }}/> {tr("Ожидают моего согласования")}</label>}
      <SelectField label={tr("Очередь восстановления")} value={recoveryQueue} onChange={event=>{
        const value=event.target.value;
        setRecoveryQueue(value==="reconcile"||value==="stopped"?value:"all");
        setRunStatus(AutomationRunStatus.UNSPECIFIED);setHistoryErrorsOnly(false);setAwaitingMyApproval(false);setRunCursor("");
      }}>
        <option value="all">{tr("Все состояния")}</option>
        <option value="reconcile">{tr("Требуется сверка квитанции")}</option>
        <option value="stopped">{tr("Отказ или исчерпанный лимит")}</option>
      </SelectField>
      {recoveryQueue!=="all"&&<p>{tr("Исчерпанный лимит допускает одну дополнительную попытку с причиной, если сервер разрешает восстановление. Отклонение и согласования не обходятся.")}</p>}
      {runFilter&&<TextField label={tr("Закреплённая версия правила")} type="number" value={runVersion}
        onChange={event=>{setRunVersion(event.target.value);setRunCursor("");}}/>}
      {!validRunVersion&&<p role="alert">{tr("Укажите положительный целый номер версии.")}</p>}
      </>}
      <QueryNotice query={runs}/>
      {runs.data?.summary&&<section aria-label={tr("Сводка запусков")}>
        <h3>{tr(runFilter?"Сводка по выбранному правилу и фильтрам":"Сводка по всем правилам и фильтрам")}</h3>
        <dl>
          <div><dt>{tr("Всего запусков")}</dt><dd>{runs.data.summary.total.toString()}</dd></div>
          <div><dt>{tr("Подтверждено")}</dt><dd>{runs.data.summary.committed.toString()}</dd></div>
          <div><dt>{tr("Незавершённые")}</dt><dd>{runs.data.summary.pending.toString()}</dd></div>
          <div><dt>{tr("Отменено")}</dt><dd>{runs.data.summary.cancelled.toString()}</dd></div>
          <div><dt>{tr("Без действия")}</dt><dd>{runs.data.summary.noAction.toString()}</dd></div>
          <div><dt>{tr("Попыток исполнения")}</dt><dd>{runs.data.summary.attempts.toString()}</dd></div>
          <div><dt>{tr("Запланировано действий")}</dt><dd>{runs.data.summary.plannedActions.toString()}</dd></div>
          <div><dt>{tr("Подтверждено действий")}</dt><dd>{runs.data.summary.confirmedActions.toString()}</dd></div>
          <div><dt>{tr("Попыток отдельных действий")}</dt><dd>{runs.data.summary.actionAttempts.toString()}</dd></div>
          <div><dt>{tr("Зафиксировано ошибок действий")}</dt><dd>{runs.data.summary.actionFailureEvents.toString()}</dd></div>
          <div><dt>{tr("Допусков с неизвестным исходом")}</dt><dd>{runs.data.summary.unknownActionAdmissions.toString()}</dd></div>
          <div><dt>{tr("С текущим кодом ошибки")}</dt><dd>{runs.data.summary.withCurrentError.toString()}</dd></div>
          <div><dt>{tr("Ошибок исполнения в истории")}</dt><dd>{runs.data.summary.historyErrorEvents.toString()}</dd></div>
          <div><dt>{tr("Запусков с ошибками в истории")}</dt><dd>{runs.data.summary.runsWithHistoryErrors.toString()}</dd></div>
          <div><dt>{tr("Подтверждено после ошибки")}</dt><dd>{runs.data.summary.committedAfterHistoryError.toString()}</dd></div>
          <div><dt>{tr("Среднее время до подтверждения (мс)")}</dt><dd>{runs.data.summary.completionSamples>0n?
            runs.data.summary.meanCompletionMillis.toString():"—"}</dd></div>
          <div><dt>{tr("Максимальное время до подтверждения (мс)")}</dt><dd>{runs.data.summary.completionSamples>0n?
            runs.data.summary.maxCompletionMillis.toString():"—"}</dd></div>
          <div><dt>{tr("Самый ранний незавершённый запуск")}</dt><dd>{runs.data.summary.oldestPendingCreatedAtUnixMillis===undefined?"—":
            dateMillisText(Number(runs.data.summary.oldestPendingCreatedAtUnixMillis))}</dd></div>
        </dl>
        <p>{tr("Подтверждённых запусков с измеренным временем: {count}. Включено ожидание согласований и сроков. Сводка — текущий снимок, не только текущая страница. История ошибок учитывает зафиксированные отклонённые, повторяемые и неопределённые результаты исполнения, даже после восстановления. Не включает ошибки до создания запуска. Денежные затраты не измеряются.",{count:runs.data.summary.completionSamples.toString()})}</p>
      </section>}
      <Button variant="secondary" disabled={runs.busy}
        onClick={()=>void runs.reload().catch(()=>{})}>{tr("Обновить историю")}</Button>
      {runs.data?.runs.map(run=>{
        const state=runDisposition(run.disposition);
        const gate=run.approvalGate;
        const email=me.data?.email??"";
        const canDecide=isAdmin&&humanMember(email)&&gate?.status===AutomationApprovalGateStatus.WAITING_APPROVAL&&(
          (email===(gate.firstDelegate||gate.firstApprover)&&gate.firstDecision===AutomationApprovalDecision.UNSPECIFIED)||
          (email===(gate.secondDelegate||gate.secondApprover)&&gate.secondDecision===AutomationApprovalDecision.UNSPECIFIED&&
           (gate.mode===AutomationApprovalMode.PARALLEL||gate.firstDecision===AutomationApprovalDecision.APPROVE)));
        return <Card key={run.ruleId+"/"+run.sourceEventId} title={tr(state.title)}>
        <p>{tr("Правило")}: {run.ruleId} · {tr("Версия")}: {run.ruleVersion.toString()}</p>
        <PinnedRuleInspector ruleId={run.ruleId} version={run.ruleVersion} locale={locale}/>
        {run.conditionEvidenceAvailable?<details><summary>{tr("Результаты проверки условий")}</summary>
          {run.conditionEvidence.length===0?<p>{tr("Правило без условий.")}</p>:
            run.conditionEvidence.map((group,index)=><section key={index}>
              <h4>{tr("Группа")} {index+1}</h4>
              <ol>{group.predicateOutcomes.map((outcome,predicate)=><li key={predicate}>
                {tr("Условие")} {predicate+1}: {tr(outcome===AutomationConditionOutcome.MATCHED?"Выполнено":
                  outcome===AutomationConditionOutcome.FALSE?"Не выполнено":
                    outcome===AutomationConditionOutcome.UNKNOWN?"Факт неизвестен":"Неизвестный результат")}
              </li>)}</ol>
            </section>)}
        </details>:<p>{tr("Для исторического запуска отдельные результаты условий не сохранены.")}</p>}
        <p>{tr("Источник")}: {tr(triggerLabel(run.sourceType))} · ID: {run.sourceId} · версия: {run.sourceVersion.toString()}</p>
        {run.sourceType===AutomationTrigger.DEAL_CHANGED&&<p>{tr("Сделка")}: {run.sourceRecordId} · {tr("Событие")}: {run.sourceDealAction}</p>}
        {run.sourceType===AutomationTrigger.CASE_ASSIGNMENT_CHANGED&&<p>{tr("Обращение")}: {run.sourceRecordId}</p>}
        {run.sourceType===AutomationTrigger.HEALTH_THRESHOLD_CROSSED&&<p>{tr("Снимки здоровья")}: {run.sourcePreviousRecordId} → {run.sourceRecordId}</p>}
        {(run.sourceType===AutomationTrigger.TASK_ASSIGNMENT_CHANGED||run.sourceType===AutomationTrigger.TASK_OVERDUE)&&run.sourceRecordId&&<p>{tr("Исходная задача")}: {run.sourceRecordId}</p>}
        {run.importResult&&<p>{tr("Импорт")} {run.sourceRecordId}: {tr(run.importResult.outcome==="completed"?"Успешно":run.importResult.outcome==="partial"?"Частично":run.importResult.outcome==="rejected"?"Все строки отклонены":run.importResult.outcome==="cancelled"?"Отменён":"Неизвестный итог импорта")} · {tr("успешно")} {run.importResult.succeededRows.toString()} · {tr("отклонено")} {run.importResult.invalidRows.toString()} · {tr("всего")} {run.importResult.totalRows.toString()} · {tr("обработано")} {run.importResult.checkpoint.toString()}</p>}
        {run.sourceType===AutomationTrigger.SCHEDULE_DUE&&<p>{tr("Такт UTC")}: {new Date(Number(run.sourceVersion)).toISOString()}</p>}
        <p>{tr("Оригинальный запрос")}: {run.originalRequestId}</p>
        <details>
          <summary>{tr("Доказательства исходного запуска")}</summary>
          <dl>
            <div><dt>{tr("Инициатор")}</dt><dd>{run.requestedBy||tr("Не сохранён")}</dd></div>
            {run.serviceInitiation&&<>
              <div><dt>{tr("Область сервисного запуска")}</dt><dd>{tr(run.serviceInitiation.scope===AutomationServiceScope.INTERACTION_SINGLE_TASK?"Одна задача из обычного взаимодействия в своей организации":"Неизвестная область сервисного запуска")}</dd></div>
              <div><dt>{tr("Закреплённая версия членства")}</dt><dd>{run.serviceInitiation.memberVersion.toString()}</dd></div>
            </>}
            <div><dt>{tr("ID события")}</dt><dd>{run.sourceEventId}</dd></div>
            <div><dt>{tr("Создан")}</dt><dd>{run.createdAtUnixMillis>0n?dateMillisText(Number(run.createdAtUnixMillis)):tr("Не сохранено")}</dd></div>
            <div><dt>{tr("Подтверждён")}</dt><dd>{run.completedAtUnixMillis>0n?dateMillisText(Number(run.completedAtUnixMillis)):tr("Нет отметки подтверждения")}</dd></div>
            <div><dt>{tr("Время до подтверждения (мс)")}</dt><dd>{run.completionDurationMillis?.toString()??tr("Не измерено")}</dd></div>
            <div><dt>{tr("Денежные затраты")}</dt><dd>{tr("Не измерено")}</dd></div>
            <div><dt>{tr("SHA-256 исходного намерения")}</dt><dd>{run.originalIntentDigest||tr("Историческое доказательство отсутствует")}</dd></div>
          </dl>
          <p>{tr("Хеш фиксирует исходное намерение запуска, а не все значения источника. Содержимое исходного запроса и ключ повторного исполнения не раскрываются.")}</p>
        </details>
        {gate&&<section aria-label={tr("Согласование запуска")}>
          <h3>{tr(approvalStatusLabel(gate.status))}</h3>
          {gate.coveredTaskIds.length>1&&<p>{tr("Согласование всего графа:")}</p>}
          <p>{tr("Действия, охваченные согласованием")}: {gate.coveredTaskIds.map(id=>run.actionEvidence.find(action=>action.taskId===id)?.taskSubject||id).join(" · ")}</p>
          <p>{tr("Согласуемая задача")}: {gate.pinnedSubject} · {tr("Исполнитель")}: {gate.pinnedOwnerTeamId?tr("Команда")+": "+gate.pinnedOwnerTeamId:gate.pinnedAssigneeEmail} · {tr(actionPriorityLabel(gate.pinnedTaskPriority))}</p>
          {gate.pinnedReminderAfterSeconds>0n&&<p>{tr("Напоминание")}: {gate.pinnedReminderAfterSeconds.toString()} {tr("сек.")}</p>}
          {gate.pinnedDueAfterSeconds>0n&&<p>{tr("Срок задачи после начала создания")}: {gate.pinnedDueAfterSeconds.toString()} сек.</p>}
          {gate.pinnedDueAtUnixNanos!==undefined&&<p>{tr("Срок задачи")}: {dateMillisText(Number(gate.pinnedDueAtUnixNanos/1_000_000n))}</p>}
          {gate.mode===AutomationApprovalMode.PARALLEL&&<p>{tr("Объединение")}: {tr(gate.joinAny?"достаточно одного одобрения":"требуются оба одобрения")}</p>}
          <p>{gate.firstApprover}{gate.firstDelegate&&" → "+gate.firstDelegate}: {tr(decisionLabel(gate.firstDecision))}</p>
          {gate.secondApprover&&<p>{gate.secondApprover}{gate.secondDelegate&&" → "+gate.secondDelegate}: {tr(decisionLabel(gate.secondDecision))}</p>}
          <p>{tr("Не ранее")}: {dateMillisText(Number(gate.notBeforeUnixMillis))} ·
            {tr("Истекает")}: {dateMillisText(Number(gate.expiresAtUnixMillis))}</p>
          {gate.escalationSlot>0n&&<p>{tr("Эскалация: шаг {step}",{step:gate.escalationSlot.toString()})} → {gate.escalationApprover} ·
            {gate.escalatedAtUnixMillis>0n?" "+tr("передано")+" "+new Date(Number(gate.escalatedAtUnixMillis)).toISOString():
              " "+tr("срок")+" "+new Date(Number(gate.escalationDueUnixMillis)).toISOString()}</p>}
          {canDecide&&<>
            <Button disabled={pending} onClick={()=>decide(run,AutomationApprovalDecision.APPROVE)}>{tr("Одобрить запуск")}</Button>{" "}
            <Button variant="secondary" disabled={pending} onClick={()=>decide(run,AutomationApprovalDecision.REJECT)}>{tr("Отклонить запуск")}</Button>
            {((email===gate.firstApprover&&!gate.firstDelegate)||(email===gate.secondApprover&&!gate.secondDelegate))&&<>
              <SelectField label={tr("Передать свой голос действующему администратору")} value={delegateByRun[run.taskId]??""}
                onChange={event=>setDelegateByRun(old=>({...old,[run.taskId]:event.target.value}))}>
                <option value="">{tr("Выберите администратора")}</option>
                {approvers.filter(m=>![gate.firstApprover,gate.secondApprover,gate.firstDelegate,gate.secondDelegate,gate.escalationApprover].includes(m.email))
                  .map(m=><option key={m.email} value={m.email}>{m.email}</option>)}
              </SelectField>
              <Button variant="secondary" disabled={pending||!delegateByRun[run.taskId]}
                onClick={()=>decide(run,AutomationApprovalDecision.DELEGATE,delegateByRun[run.taskId])}>{tr("Передать согласование")}</Button>
            </>}
          </>}
        </section>}
        <section aria-label={tr("Действия запуска")}>
          <h3>{tr("Действия запуска")}</h3>
          {run.actionEvidence.length===0?<p>{tr("Исполняемые действия отсутствуют")}</p>:
            <ol>{run.actionEvidence.map(action=><li key={action.actionNumber}>
              {tr(taskOperationLabel(action.kind))} · {action.taskId} · {tr("Попыток исполнения")}: {action.attemptCount.toString()}
              {action.kind!==AutomationActionKind.CREATE_TASK&&<p>{tr("Целевой ресурс")}: {action.resourceId} · {tr("Версия")} {action.expectedResourceVersion.toString()}</p>}
               {action.approveQuote&&<p>{tr("Редакция предложения")}: {action.approveQuote.quoteRevision.toString()}</p>}
              {action.taskSubject&&<p>{tr("Закреплённое действие")}: {action.taskSubject} · {tr(actionPriorityLabel(action.taskPriority))}
                {action.dueAfterSeconds>0n&&<> · {tr("Относительный срок")}: {action.dueAfterSeconds.toString()} {tr("сек.")}</>}</p>}
              {action.descriptionPatch!==undefined&&<p>{action.descriptionPatch||tr("Описание будет очищено")}</p>}
              {action.clearDue&&<p>{tr("Срок будет очищен")}</p>}
              {action.waitForCompletion&&<>
                <p>{tr(action.completionJoinAny?"Достаточно завершения любой предыдущей задачи":"Ждать завершения предыдущих задач")}: {tr(action.completionPending?"Условие завершения ещё не выполнено":"Условие завершения выполнено")}</p>
                <p>{tr("Незавершённые предыдущие задачи")}: {action.unfinishedPredecessorIds.join(", ")||"—"}</p>
              </>}
              <p>{tr("Операция владельца")}: {action.capabilityMethod} · v{action.capabilityVersion}</p>
              <p>{tr("Ответственный действия")}: {action.ownerTeamId?tr("Команда")+": "+action.ownerTeamId:action.assigneeEmail}</p>
              <p>{tr("Напоминание")}: {action.reminderAfterSeconds.toString()} {tr("сек.")}</p>
              <p>{tr("Базовая задержка повтора")}: {action.retryDelaySeconds.toString()} {tr("сек.")} · {tr("Лимит попыток действия")}: {action.attemptLimit.toString()}</p>
              <p>{action.dependsOnTaskIds.map(id=>run.actionEvidence.find(node=>node.taskId===id)?.taskSubject||id).join(", ")||tr("Нет зависимостей")}</p>
              <p>{tr(({
                [AutomationActionPhase.WAITING]:"Ожидает исполнения",
                [AutomationActionPhase.WAITING_DEPENDENCY]:"Ожидает предыдущее действие",
                [AutomationActionPhase.WAITING_TIME]:"Ожидает срока действия",
                [AutomationActionPhase.ADMITTED]:"Допущено к исполнению",
                [AutomationActionPhase.RECONCILE_RECEIPT]:"Требуется сверка",
                [AutomationActionPhase.CONFIRMED]:"Действие подтверждено",
                [AutomationActionPhase.STOPPED]:"Исполнение остановлено",
                [AutomationActionPhase.UNSPECIFIED]:"Состояние неизвестно",
              } satisfies Record<AutomationActionPhase,string>)[action.phase]??"Состояние неизвестно")}</p>
              {action.stopReason!==AutomationActionStopReason.UNSPECIFIED&&<p>{tr("Причина остановки действия")}: {tr(({
                [AutomationActionStopReason.UNSPECIFIED]:"Состояние неизвестно",
                [AutomationActionStopReason.OWNER_REJECTED]:"Владелец отклонил действие",
                [AutomationActionStopReason.APPROVAL_TERMINAL]:"Согласование завершено без допуска",
                [AutomationActionStopReason.RUN_CANCELLED]:"Запуск отменён",
                [AutomationActionStopReason.RUN_FAILED]:"Запуск остановлен после ошибки",
                [AutomationActionStopReason.RUN_BUDGET_EXHAUSTED]:"Исчерпан бюджет запуска",
                [AutomationActionStopReason.RULE_SUPERSEDED]:"Версия правила заменена",
                [AutomationActionStopReason.SOURCE_STALE]:"Источник устарел",
                [AutomationActionStopReason.ACTION_BUDGET_EXHAUSTED]:"Исчерпан бюджет действия",
              } satisfies Record<AutomationActionStopReason,string>)[action.stopReason]??"Состояние неизвестно")}</p>}
              {action.actionApprovalGate?(()=>{
                const own=action.actionApprovalGate;
                const canVote=isAdmin&&humanMember(email)&&own.status===AutomationApprovalGateStatus.WAITING_APPROVAL&&(
                  (email===(own.firstDelegate||own.firstApprover)&&own.firstDecision===AutomationApprovalDecision.UNSPECIFIED)||
                  (email===(own.secondDelegate||own.secondApprover)&&own.secondDecision===AutomationApprovalDecision.UNSPECIFIED&&
                    (own.mode===AutomationApprovalMode.PARALLEL||own.firstDecision===AutomationApprovalDecision.APPROVE)));
                return <section aria-label={tr("Согласование действия")}>
                  <p>{tr("Индивидуальное согласование действия")}: {tr(approvalStatusLabel(own.status))} · {approvalModeLabel(own.mode)}</p>
                  <p>{own.firstApprover}{own.firstDelegate&&" → "+own.firstDelegate}: {decisionLabel(own.firstDecision)}</p>
                  {own.secondApprover&&<p>{own.secondApprover}{own.secondDelegate&&" → "+own.secondDelegate}: {decisionLabel(own.secondDecision)}</p>}
                  <p>{dateMillisText(Number(own.notBeforeUnixMillis))} — {dateMillisText(Number(own.expiresAtUnixMillis))}</p>
                  {own.escalationSlot>0n&&<p>{tr("Эскалация согласования действия")}: {own.escalationApprover} · {dateMillisText(Number(own.escalationDueUnixMillis))}</p>}
                  {canVote&&<>
                    <Button disabled={pending} onClick={()=>decide(run,AutomationApprovalDecision.APPROVE,"",action.taskId)}>{tr("Одобрить действие")}</Button>{" "}
                    <Button variant="secondary" disabled={pending} onClick={()=>decide(run,AutomationApprovalDecision.REJECT,"",action.taskId)}>{tr("Отклонить действие")}</Button>
                    {((email===own.firstApprover&&!own.firstDelegate)||(email===own.secondApprover&&!own.secondDelegate))&&<>
                      <SelectField label={tr("Передать свой голос действующему администратору")} value={delegateByRun[action.taskId]??""}
                        onChange={event=>setDelegateByRun(old=>({...old,[action.taskId]:event.target.value}))}>
                        <option value="">—</option>{approvers.filter(m=>![own.firstApprover,own.secondApprover,own.firstDelegate,own.secondDelegate,own.escalationApprover].includes(m.email))
                          .map(m=><option key={m.email} value={m.email}>{m.email}</option>)}
                      </SelectField>
                      <Button variant="secondary" disabled={pending||!delegateByRun[action.taskId]}
                        onClick={()=>decide(run,AutomationApprovalDecision.DELEGATE,delegateByRun[action.taskId],action.taskId)}>{tr("Передать согласование")}</Button>
                    </>}
                  </>}
                </section>;
              })():action.approvalGateStatus!==AutomationApprovalGateStatus.UNSPECIFIED&&<p>{tr("Состояние общего согласования")}: {tr(approvalStatusLabel(action.approvalGateStatus))}</p>}
              {action.startNotBeforeUnixMillis>0n&&<p>{tr("Не ранее")}: {dateMillisText(Number(action.startNotBeforeUnixMillis))}</p>}
              {action.retryNotBeforeUnixMillis>0n&&<p>{tr("Повтор не ранее")}: {dateMillisText(Number(action.retryNotBeforeUnixMillis))}</p>}
              {action.recovery&&<div>
                <p>{tr("Оператор разрешил дополнительную попытку")}: {action.recovery.actor} · {dateMillisText(Number(action.recovery.authorizedAtUnixMillis))}</p>
                <p>{tr("Причина восстановления действия")}: {action.recovery.reason} · {action.recovery.originalRequestId}</p>
              </div>}
              {isAdmin&&humanMember(email)&&action.canRecover&&<div>
                <p>{tr("Разрешение не является подтверждением исполнения. Срок, согласование и полномочия сохраняются.")}</p>
                <TextField label={tr("Причина восстановления действия")} maxLength={240} value={recoveryReasons[action.taskId]??""}
                  disabled={pending} onChange={event=>setRecoveryReasons(old=>({...old,[action.taskId]:event.target.value}))}/>
                <Button variant="secondary" disabled={pending||!(recoveryReasons[action.taskId]??"").trim()}
                  onClick={()=>recoverAction(run,action.taskId)}>{tr("Разрешить одну дополнительную попытку")}</Button>
              </div>}
              {actionResourceLink(action,tr)}
              <p>{action.confirmedRequestId?tr("Квитанция подтверждена")+": "+action.confirmedRequestId:
                action.receiptObserved?tr("Квитанция обнаружена, требуется сверка"):tr("Квитанция ещё не получена")}</p>
              {action.confirmedInputDigest&&<details><summary>{tr("Контрольная сумма исходного запроса владельца")}</summary>
                <p style={{overflowWrap:"anywhere"}}><code>{action.confirmedInputDigest}</code></p>
                {action.confirmedAtUnixMillis>0n&&<p>{tr("Время подтверждения")}: {dateMillisText(Number(action.confirmedAtUnixMillis))}</p>}
              </details>}
              {action.admissions.length>0&&<details><summary>{tr("История допусков действия")}</summary>
                <ol>{action.admissions.map(admission=><li key={admission.runAttempt.toString()}>
                  {tr("Номер попытки запуска")}: {admission.runAttempt.toString()} · {admission.requestId}
                  <p>{tr("Исполнитель попытки")}: {admission.actor}</p>
                  <p>{tr("Время допуска")}: {dateMillisText(Number(admission.admittedAtUnixMillis))}</p>
                  <p>{tr(({
                    [AutomationActionAdmissionOutcome.UNSPECIFIED]:"Исход допуска неизвестен",
                    [AutomationActionAdmissionOutcome.IN_FLIGHT]:"Допуск активен",
                    [AutomationActionAdmissionOutcome.RECEIPT_OBSERVED]:"Квитанция допуска обнаружена",
                    [AutomationActionAdmissionOutcome.CONFIRMED]:"Допуск подтверждён квитанцией",
                    [AutomationActionAdmissionOutcome.FAILED]:"Ошибка допуска зафиксирована",
                    [AutomationActionAdmissionOutcome.UNKNOWN]:"Исход допуска неизвестен",
                  } satisfies Record<AutomationActionAdmissionOutcome,string>)[admission.outcome]??"Исход допуска неизвестен")}</p>
                  {admission.failureKind&&<p>{tr("Ошибка действия")}: {admission.failureKind} · {admission.errorCode}
                    {admission.failureKind!=="rejected"&&admission.retryNotBeforeUnixMillis>0n&&<> · {tr("Повтор не ранее")}: {dateMillisText(Number(admission.retryNotBeforeUnixMillis))}</>}</p>}
                </li>)}</ol>
              </details>}
            </li>)}</ol>}
        </section>
        {run.actionEvidence.length>1?<p>{tr("Защитный предел циклов графа")}: {run.attemptCount.toString()} / {run.attemptLimit.toString()}</p>:
          <p>{tr("Попыток исполнения: {attempt} из {limit}",{attempt:run.attemptCount.toString(),limit:run.attemptLimit.toString()})}</p>}
        {run.waitCalendarId&&<p>{tr("Рабочий календарь ожидания")}: {run.waitCalendarId} · {tr("Версия")} {run.waitCalendarVersion.toString()}</p>}
        {run.waitUntilUnixMillis>0n&&<p>{tr("Не ранее")}: {new Date(Number(run.waitUntilUnixMillis)).toISOString()}
          {run.waitReleasedAtUnixMillis>0n&&" · "+tr("Ожидание завершено")}</p>}
        {run.stepHistory.length>0&&<details><summary>{tr("История шагов и попыток")}</summary>
          <ol>{run.stepHistory.map((step,index)=><li key={index}>
            {tr(stepLabels[step.kind]??"Неизвестный шаг")}{step.actionNumber>0&&<> · {tr("Закреплённое действие")}: {run.actionEvidence.find(action=>action.actionNumber===step.actionNumber)?.taskSubject??String(step.actionNumber)}</>} ·
            {" "}{step.attempt.toString()} · {new Date(Number(step.atUnixMillis)).toISOString()} · {step.requestId}
            {step.errorCode&&" · "+tr(automationErrorLabel(step.errorCode))}
          </li>)}</ol>
        </details>}
        {run.lastErrorCode&&<p>{tr("Причина последней попытки:")} {tr(automationErrorLabel(run.lastErrorCode))}</p>}
        {run.disposition===AutomationRunDisposition.WAITING_ACTION_TIME&&
          <p>{tr("Не ранее")}: {dateMillisText(Number(run.nextAttemptAtUnixMillis))}</p>}
        {run.disposition===AutomationRunDisposition.BACKOFF&&
          <p>{tr("Следующая попытка")}: {dateMillisText(Number(run.nextAttemptAtUnixMillis))}</p>}
        {run.status===AutomationRunStatus.CANCELLED&&
          <p>{tr("Отмена")}: {run.cancelledBy} · {tr("Запрос")}: {run.cancelRequestId}</p>}
        {run.status===AutomationRunStatus.COMMITTED?
          <p>{!run.omitPrimaryTask&&<><a href={taskHref(run.taskId,"")}>{tr("Открыть созданную задачу")}</a> · </>}
            {run.omitPrimaryTask?tr("Квитанция первого действия"):tr("Task receipt")}: {run.taskRequestId}</p>:
          <><p>{tr(state.detail)}</p>
            {run.quotaSnapshot&&<section aria-label={tr("Текущие лимиты исполнения")}>
              <h3>{tr("Текущие лимиты исполнения")}</h3>
              <dl>{([
                ["Одновременные попытки правила",run.quotaSnapshot.ruleActive],
                ["Одновременные попытки организации",run.quotaSnapshot.tenantActive],
                ["Попытки правила за минуту",run.quotaSnapshot.ruleRecent],
                ["Попытки организации за минуту",run.quotaSnapshot.tenantRecent]
              ] as const).map(([label,usage])=>usage&&<div key={label}>
                <dt>{tr(label)}</dt><dd>{usage.used.toString()} / {usage.limit.toString()}
                  {usage.reached&&" · "+tr("Лимит достигнут")}</dd>
              </div>)}</dl>
              <p>{tr("Текущий снимок на момент чтения, не исторические показатели и не денежные затраты.")}</p>
            </section>}
            {isAdmin&&state.retry&&run.sourceType===AutomationTrigger.INTERACTION_CREATED&&
              <Button disabled={pending}
                onClick={()=>void executeRun(run.ruleId,run.sourceId,run.ruleVersion)}>{tr("Восстановить исходный запуск")}</Button>}
            {state.retry&&run.sourceType!==AutomationTrigger.INTERACTION_CREATED&&
              <p>{tr("Следующий такт Cron автоматически сверит исходный Task receipt и продолжит тот же запуск.")}</p>}
            {isAdmin&&run.canCancel&&run.actionEvidence.some(action=>action.receiptObserved)&&
              <p>{tr("Отмена остановит оставшиеся действия, но не удалит уже созданные задачи.")}</p>}
            {isAdmin&&run.canCancel&&<Button variant="secondary" disabled={pending}
              onClick={()=>void cancelMutation.runIntent(()=>prepareMutation(
                api.automations.cancelAutomationRun,{
                  ruleId:run.ruleId,sourceType:run.sourceType,sourceId:run.sourceId,
                  expectedRuleVersion:run.ruleVersion,
                  precondition:{idempotencyKey:cancelMutation.key}
                },runResource(run.ruleId,run.sourceType,run.sourceId,run.ruleVersion)
              ),async()=>{await runs.reload();})}>{tr("Отменить исходный запуск")}</Button>}</>}
      </Card>})}
      <MutationNotice state={cancelMutation}/>
      <MutationNotice state={approvalMutation}/>
      <MutationNotice state={recoveryMutation}/>
      {!runs.busy&&runs.data?.runs.length===0&&<p>{tr("Запусков пока нет.")}</p>}
      <Paging next={runs.data?.pageInfo?.nextPageToken??""} busy={runs.busy}
        onFirst={()=>setRunCursor("")}
        onNext={()=>setRunCursor(runs.data?.pageInfo?.nextPageToken??"")}/>
    </section>
  </div>;
}
